import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Window } from 'happy-dom';
import * as turndownModule from 'turndown';
// @ts-expect-error turndown-plugin-gfm ships no types
import { gfm } from 'turndown-plugin-gfm';

type Turndown = { use(plugin: unknown): void; turndown(node: unknown): string };
const TurndownService = ((turndownModule as unknown as { default?: unknown }).default ?? turndownModule) as new (options: object) => Turndown;
import { TFile } from 'obsidian';
import type { HttpResponse, Transport } from '../../src/fulltext/client';
import type { ConvertDeps } from '../../src/fulltext/convert';
import type { StateStore, VaultPort } from '../../src/fulltext/sync';
import { emptyState, type FullTextState } from '../../src/fulltext/types';
import type { MemoryVault } from './memoryVault';

const FIXTURES = join(__dirname, '..', 'fixtures', 'screvi', 'article');

type Row = Record<string, unknown>;

/** Every captured article, as GET /articles/{id}?format=html returned it (scrubbed). */
export function loadArticles(): Row[] {
	return readdirSync(FIXTURES)
		.filter((f) => f.endsWith('.html.json'))
		.map((f) => (JSON.parse(readFileSync(join(FIXTURES, f), 'utf8')) as { body: { data: Row } }).body.data)
		.sort((a, b) => String(a.saved_at).localeCompare(String(b.saved_at)));
}

const LIST_FIELDS_DROPPED = ['content', 'content_format', 'content_length', 'content_offset', 'content_truncated',
	'parse_error', 'parse_failure', 'pdf_url', 'epub_url', 'last_fetched_at', 'started_reading_at',
	'completed_reading_at', 'summary', 'transcript', 'highlights'];

export interface Fault {
	/** Matches the request URL. */
	match: RegExp;
	/** Responses to give, in order, before the real one. */
	responses: (number | 'network')[];
}

/**
 * An in-memory Screvi v1 API over the fixtures: list filters, paging,
 * max_chars/offset slicing as the real server does it (raw string offsets),
 * 404 for unknown ids, and injected faults.
 */
export class FakeScrevi {
	articles: Row[];
	requests: string[] = [];
	faults: Fault[] = [];
	constructor(articles: Row[] = loadArticles()) {
		this.articles = articles.map((a) => ({ ...a }));
	}

	private respond(status: number, json: unknown, headers: Record<string, string> = {}): HttpResponse {
		return { status, json, headers: { 'ratelimit-remaining': '90', ...headers } };
	}

	transport: Transport = async ({ url }) => {
		this.requests.push(url);
		for (const f of this.faults) {
			if (f.match.test(url) && f.responses.length) {
				const r = f.responses.shift()!;
				if (r === 'network') throw new Error('net::ERR_CONNECTION_RESET');
				return this.respond(r, { error: 'injected', code: r === 429 ? 'rate_limited' : 'internal_error' },
					r === 429 ? { 'retry-after': '3', 'ratelimit-remaining': '0' } : {});
			}
		}
		const u = new URL(url);
		const q = u.searchParams;
		const m = /\/articles(?:\/([^/]+))?$/.exec(u.pathname);
		if (!m) return this.respond(404, { code: 'not_found' });
		if (m[1]) {
			const a = this.articles.find((x) => x.id === m[1]);
			if (!a) return this.respond(404, { error: 'Article not found', code: 'not_found' });
			const full = typeof a.content === 'string' ? a.content : null;
			const offset = Number(q.get('offset') ?? 0);
			const max = q.has('max_chars') ? Number(q.get('max_chars')) : Infinity;
			const content = full === null ? null : full.slice(offset, offset + max);
			return this.respond(200, {
				data: {
					...a,
					content,
					content_length: full?.length ?? 0,
					content_offset: offset,
					content_truncated: full !== null && offset + (content?.length ?? 0) < full.length,
				},
			});
		}
		let rows = this.articles.filter((a) => a.deleted !== true);
		if (q.get('tag')) rows = rows.filter((a) => (a.tags as { name: string }[]).some((t) => t.name.toLowerCase() === q.get('tag')!.toLowerCase()));
		if (q.get('has_highlights') === 'true') rows = rows.filter((a) => Number(a.highlight_count) > 0);
		if (q.get('home_status')) rows = rows.filter((a) => a.home_status === q.get('home_status'));
		if (q.get('order') !== 'asc') rows = [...rows].reverse();
		const perPage = Number(q.get('per_page') ?? 20);
		const page = Number(q.get('page') ?? 1);
		const slice = rows.slice((page - 1) * perPage, page * perPage).map((a) => {
			const row = { ...a };
			for (const k of LIST_FIELDS_DROPPED) delete row[k];
			return row;
		});
		return this.respond(200, {
			data: slice,
			pagination: { page, per_page: perPage, total: rows.length, total_pages: Math.ceil(rows.length / perPage), has_more: page * perPage < rows.length },
		});
	};

	/** Files behind pdf_url and <img src>: PDFs and URLs with an image extension exist, the rest 404. */
	download = async (url: string) => {
		const ext = /\.(png|jpe?g|gif|webp|svg)$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase();
		const isPdf = this.articles.some((a) => a.pdf_url === url);
		if (!isPdf && !ext) return { status: 404, headers: {} as Record<string, string>, arrayBuffer: new ArrayBuffer(0) };
		const type = isPdf ? 'application/pdf' : `image/${ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext}`;
		const bytes = new TextEncoder().encode(`bytes of ${url}`);
		return { status: 200, headers: { 'content-type': type } as Record<string, string>, arrayBuffer: bytes.buffer.slice(0) as ArrayBuffer };
	};
}

/** A clock that never waits: sleeping advances time instantly. */
export function fakeClock() {
	let t = 0;
	const slept: number[] = [];
	return { now: () => t, sleep: async (ms: number) => { slept.push(ms); t += ms; }, slept };
}

let domWindow: Window | undefined;
const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
turndown.use(gfm);

/** Stand-in for Obsidian's DOM and htmlToMarkdown (which is Turndown-based) in tests. */
export const testConvert: ConvertDeps = {
	parseHtml: (html) => {
		// happy-dom keeps every document a window ever made until the window is
		// closed, so each body gets its own window and the previous one is closed.
		void domWindow?.happyDOM.close();
		domWindow = new Window();
		domWindow.document.body.innerHTML = html;
		return domWindow.document as unknown as Document;
	},
	toMarkdown: (root) => turndown.turndown(root),
};

/** VaultPort over MemoryVault, counting every write. */
export function memoryPort(vault: MemoryVault): VaultPort {
	const file = (path: string) => vault.getAbstractFileByPath(path) as TFile;
	return {
		markdownFiles: (folder) => [...vault.files.keys()].filter((p) => p.startsWith(folder + '/') && p.endsWith('.md')),
		read: async (path) => vault.read(file(path)),
		exists: (path) => vault.getAbstractFileByPath(path) !== null,
		create: async (path, content) => { await vault.create(path, content); },
		modify: async (path, content) => vault.modify(file(path), content),
		createBinary: async (path, data) => { await vault.createBinary(path, data); },
		ensureFolder: async (path) => {
			const parts = path.split('/');
			for (let i = 1; i <= parts.length; i++) {
				const p = parts.slice(0, i).join('/');
				if (!vault.getAbstractFileByPath(p)) await vault.createFolder(p);
			}
		},
	};
}

export function memoryState(initial: FullTextState = emptyState()): StateStore & { state: FullTextState; saves: number } {
	const s = { state: initial, saves: 0 } as StateStore & { state: FullTextState; saves: number };
	s.load = async () => JSON.parse(JSON.stringify(s.state)) as FullTextState;
	s.save = async (st) => { s.state = JSON.parse(JSON.stringify(st)) as FullTextState; s.saves++; };
	return s;
}
