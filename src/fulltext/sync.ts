import type { ArticlesClient } from './client';
import { convertBody, escapeInline, imageUrls, type ConvertDeps } from './convert';
import {
	adoptNote, hasHighlightsOutsideRegion, newNote, noteArticleId, readFrontmatter, refreshNote,
	withMissingKeys, withoutKey, type ArticleProperties,
} from './note';
import { hash } from './region';
import { isSkipped } from './skip';
import type { ArticleDetail, ArticleFilter, ArticleId, ArticleRecord, ArticleSummary, FullTextState } from './types';

/** The vault calls the sync makes. Each write is one call, so a crash leaves whole files. */
export interface VaultPort {
	markdownFiles(folder: string): string[];
	read(path: string): Promise<string>;
	exists(path: string): boolean;
	create(path: string, content: string): Promise<void>;
	modify(path: string, content: string): Promise<void>;
	createBinary(path: string, data: ArrayBuffer): Promise<void>;
	ensureFolder(path: string): Promise<void>;
}

export interface StateStore {
	load(): Promise<FullTextState>;
	save(state: FullTextState): Promise<void>;
}

export type Download = (url: string) => Promise<{ status: number; headers: Record<string, string>; arrayBuffer: ArrayBuffer }>;

export interface FullTextOptions {
	baseFolder: string;
	filter: ArticleFilter;
	/** Hosts whose articles get no new note. */
	skipHosts: ReadonlySet<string>;
	template: string;
	downloadAttachments: boolean;
	/** Refetch everything and retry failed downloads. */
	force: boolean;
	/** YYYY-MM-DD, written as screvi_deleted. */
	today: string;
	fileName(title: string): string;
	render(template: string, context: Record<string, unknown>): string;
	convert: ConvertDeps;
}

export interface FullTextReport {
	listed: number;
	created: number;
	updated: number;
	unchanged: number;
	/** Regions the user edited; left alone. */
	edited: number;
	/** Still being parsed by Screvi; retried next sync. */
	pending: number;
	deleted: number;
	/** Notes found deleted from the vault since the last sync; not written again. */
	removed: number;
}

const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
const IMAGE_EXT: Record<string, string> = {
	'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
	'image/svg+xml': 'svg', 'image/avif': 'avif',
};

/** Everything in a list row that changes what the note says, plus the template itself. */
export function fingerprint(a: ArticleSummary, template: string): string {
	const tags = a.tags.map((t) => t.name).sort().join(',');
	return [a.updatedAt, a.highlightCount, a.homeStatus, a.status, a.favorite, tags, hash(template)].join('|');
}

function noteTitle(a: ArticleSummary): string {
	const t = (a.title ?? '').trim();
	if (t && !/^(document|untitled)$/i.test(t)) return t;
	try {
		const last = decodeURIComponent(new URL(a.url).pathname.split('/').filter(Boolean).pop() ?? '');
		if (last) return last.replace(/\.pdf$/i, '');
	} catch { /* not a URL */ }
	return a.sourceDomain ?? a.id;
}

const isYouTube = (url: string) => /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\//i.test(url);

export class FullTextSync {
	private index = new Map<ArticleId, { path: string; adopted: boolean }>();
	private report: FullTextReport = { listed: 0, created: 0, updated: 0, unchanged: 0, edited: 0, pending: 0, deleted: 0, removed: 0 };

	constructor(
		private client: ArticlesClient,
		private vault: VaultPort,
		private store: StateStore,
		private download: Download,
		private opts: FullTextOptions,
	) {}

	async run(onProgress: (done: number, total: number) => void = () => {}): Promise<FullTextReport> {
		const state = await this.store.load();
		const { articles } = await this.client.listAll(this.opts.filter);
		this.report.listed = articles.length;
		await this.buildIndex();

		let done = 0;
		for (const a of articles) {
			await this.syncOne(a, state);
			onProgress(++done, articles.length);
		}

		// Deletions leave no tombstone in the API: an article we manage that the
		// unfiltered list no longer has is checked with a GET, and only a 404 counts.
		const everything = this.opts.filter.mode === 'all' ? articles : (await this.client.listAll({ mode: 'all' })).articles;
		const present = new Set<string>(everything.map((a) => a.id));
		const managed = new Set<string>([
			...Object.keys(state.articles),
			...[...this.index].filter(([, n]) => n.adopted).map(([id]) => id),
		]);
		for (const id of managed) {
			const record = state.articles[id];
			if (present.has(id) || record?.status === 'deleted') continue;
			if (record?.status === 'removed' && !this.index.has(id as ArticleId)) continue;
			if (await this.client.fetchArticle(id as ArticleId)) continue;
			if (record?.status === 'pending' && !record.path) {
				delete state.articles[id];
				await this.store.save(state);
				continue;
			}
			await this.markDeleted(id as ArticleId, state);
		}
		return this.report;
	}

	private async buildIndex() {
		this.index.clear();
		for (const path of this.vault.markdownFiles(this.opts.baseFolder)) {
			const found = noteArticleId(await this.vault.read(path));
			if (!found) continue;
			const prior = this.index.get(found.id);
			// Two notes for one article: the adopted one (screvi_id) wins.
			if (!prior || (!prior.adopted && found.adopted)) this.index.set(found.id, { path, adopted: found.adopted });
		}
	}

	private async syncOne(a: ArticleSummary, state: FullTextState) {
		const fp = fingerprint(a, this.opts.template);
		const record = state.articles[a.id];
		const indexed = this.index.get(a.id);
		if (!indexed && record && await this.userRemoved(a.id, record, state)) return;
		// Only new notes are skipped: one already here stays up to date, and one
		// the user brought back has a record.
		if (!indexed?.adopted && !record && isSkipped(a.url, this.opts.skipHosts)) return;
		if (a.parseState === 'queued' || a.parseState === 'fetching') {
			this.report.pending++;
			state.articles[a.id] = { path: indexed?.path ?? '', fingerprint: '', status: 'pending' };
			await this.store.save(state);
			return;
		}
		if (!this.opts.force && record && record.fingerprint === fp
			&& (record.status === 'synced' || record.status === 'edited' || record.status === 'detached')
			&& indexed?.path === record.path) {
			this.report.unchanged++;
			return;
		}

		const detail = await this.client.fetchArticle(a.id);
		if (!detail) return; // gone since the list call; the deletion pass handles it
		if (detail.body.kind === 'pending') {
			this.report.pending++;
			state.articles[a.id] = { path: indexed?.path ?? '', fingerprint: '', status: 'pending' };
			await this.store.save(state);
			return;
		}

		const content = await this.bodyMarkdown(detail, state);
		const pdf = detail.body.kind === 'pdf' && this.opts.downloadAttachments
			? await this.attach(detail.body.pdfUrl, 'pdf', state, noteTitle(detail)) : null;
		const status = await this.upsert(detail, content, pdf);
		state.articles[a.id] = { path: this.index.get(a.id)?.path ?? '', fingerprint: fp, status };
		await this.store.save(state);
	}

	/**
	 * Whether the user deleted this article's note. The file must be gone from the
	 * path it was written to: after a change of base folder it is still there.
	 */
	private async userRemoved(id: ArticleId, record: ArticleRecord, state: FullTextState): Promise<boolean> {
		if (record.status === 'removed') return true;
		if (!record.path || this.vault.exists(record.path)) return false;
		state.articles[id] = { path: record.path, fingerprint: '', status: 'removed' };
		this.report.removed++;
		await this.store.save(state);
		return true;
	}

	private async bodyMarkdown(detail: ArticleDetail, state: FullTextState): Promise<string> {
		if (detail.body.kind !== 'html') return '';
		const local = new Map<string, string>();
		if (this.opts.downloadAttachments) {
			for (const url of imageUrls(detail.body.html, this.opts.convert)) {
				const path = await this.attach(url, 'image', state);
				if (path) local.set(url, path);
			}
		}
		return convertBody(detail.body.html, this.opts.convert, (url) => local.get(url) ?? null);
	}

	/** Download once into the attachments folder; the URL→path map is the dedupe record. */
	private async attach(url: string, kind: 'image' | 'pdf', state: FullTextState, title?: string): Promise<string | null> {
		const known = state.attachments[url];
		if (typeof known === 'string' && this.vault.exists(known)) return known;
		if (known && typeof known === 'object' && !this.opts.force) return null;
		const folder = `${this.opts.baseFolder}/Attachments`;
		let res;
		try {
			res = await this.download(url);
		} catch {
			state.attachments[url] = { failedAt: this.opts.today };
			return null;
		}
		const type = (res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
		const ok = res.status === 200 && res.arrayBuffer.byteLength > 0 && res.arrayBuffer.byteLength <= ATTACHMENT_MAX_BYTES
			&& (kind === 'pdf' ? type === 'application/pdf' : type in IMAGE_EXT);
		if (!ok) {
			state.attachments[url] = { failedAt: this.opts.today };
			return null;
		}
		let path: string;
		if (kind === 'pdf') {
			const base = this.opts.fileName(title ?? 'document') || 'document';
			path = `${folder}/${base}.pdf`;
			const owner = Object.entries(state.attachments).find(([, p]) => p === path)?.[0];
			if (owner && owner !== url) path = `${folder}/${base} ${hash(url).slice(0, 6)}.pdf`;
		} else {
			path = `${folder}/${hash(url).slice(0, 12)}.${IMAGE_EXT[type]}`;
		}
		await this.vault.ensureFolder(folder);
		if (!this.vault.exists(path)) await this.vault.createBinary(path, res.arrayBuffer);
		state.attachments[url] = path;
		return path;
	}

	private props(d: ArticleDetail): ArticleProperties {
		return {
			title: noteTitle(d),
			author: d.author ?? undefined,
			type: 'article',
			source: d.url,
			screvi: d.screviUrl,
			screvi_id: d.id,
			saved: d.savedAt.slice(0, 10),
		};
	}

	private context(d: ArticleDetail, content: string, pdf: string | null, highlightsElsewhere: boolean): Record<string, unknown> {
		return {
			id: d.id,
			title: escapeInline(noteTitle(d)),
			author: d.author ? escapeInline(d.author) : '',
			url: d.url,
			screvi_url: d.screviUrl,
			excerpt: d.excerpt ? escapeInline(d.excerpt) : '',
			note: d.note ? escapeInline(d.note) : '',
			summary: d.summary ? escapeInline(d.summary) : '',
			saved_at: d.savedAt,
			published_date: d.publishedDate ?? '',
			site_name: d.siteName ?? '',
			word_count: d.wordCount,
			reading_time_minutes: d.readingTimeMinutes,
			status: d.status,
			home_status: d.homeStatus,
			favorite: d.favorite,
			tags: d.tags,
			highlights: d.highlights.map((h) => ({ ...h, content: escapeInline(h.content), note: h.note ? escapeInline(h.note) : '' })),
			highlights_elsewhere: highlightsElsewhere,
			content,
			pdf: pdf ?? '',
			parse_failed: d.body.kind === 'failed',
		};
	}

	private async upsert(d: ArticleDetail, content: string, pdf: string | null): Promise<'synced' | 'edited' | 'detached'> {
		const props = this.props(d);
		const known = this.index.get(d.id);
		if (known) {
			const text = await this.vault.read(known.path);
			const rendered = this.opts.render(this.opts.template, this.context(d, content, pdf, hasHighlightsOutsideRegion(text)));
			if (!known.adopted) {
				await this.vault.modify(known.path, adoptNote(text, d.id, props, rendered));
				this.index.set(d.id, { path: known.path, adopted: true });
				this.report.updated++;
				return 'synced';
			}
			const update = refreshNote(text, d.id, rendered);
			if (update.kind === 'edited') { this.report.edited++; return 'edited'; }
			if (update.kind === 'missing') { this.report.unchanged++; return 'detached'; }
			// Properties are the user's after the note exists: only screvi_deleted, ours, is taken back.
			const base = update.kind === 'replace' ? update.note : text;
			const next = withoutKey(base, 'screvi_deleted');
			if (next === text) { this.report.unchanged++; return 'synced'; }
			await this.vault.modify(known.path, next);
			this.report.updated++;
			return 'synced';
		}

		const folder = `${this.opts.baseFolder}/${isYouTube(d.url) ? 'YouTube' : 'Articles'}`;
		const base = this.opts.fileName(props.title ?? '') || d.id;
		for (let n = 1; ; n++) {
			const path = `${folder}/${n === 1 ? base : `${base} (${n})`}.md`;
			if (!this.vault.exists(path)) {
				const rendered = this.opts.render(this.opts.template, this.context(d, content, pdf, false));
				await this.vault.ensureFolder(folder);
				await this.vault.create(path, newNote(d.id, props, rendered));
				this.index.set(d.id, { path, adopted: true });
				this.report.created++;
				return 'synced';
			}
			// A note from before notes carried any id, at the path this title maps to: adopt it.
			const text = await this.vault.read(path);
			if (!noteArticleId(text) && !readFrontmatter(text)?.keys.has('screvi')) {
				this.index.set(d.id, { path, adopted: false });
				return this.upsert(d, content, pdf);
			}
		}
	}

	private async markDeleted(id: ArticleId, state: FullTextState) {
		const path = this.index.get(id)?.path ?? state.articles[id]?.path ?? '';
		if (path && this.vault.exists(path)) {
			const text = await this.vault.read(path);
			const next = withMissingKeys(text, { screvi_deleted: this.opts.today });
			if (next !== text) await this.vault.modify(path, next);
		}
		state.articles[id] = { path, fingerprint: '', status: 'deleted' };
		this.report.deleted++;
		await this.store.save(state);
	}
}
