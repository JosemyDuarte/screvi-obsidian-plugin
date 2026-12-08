import type {
	ArticleBody, ArticleDetail, ArticleHighlight, ArticleId, ArticleSummary, ArticleTag, Pagination, ParseState,
} from './types';

// Boundary parsers for /api/v1 responses. Everything past here trusts the types.

type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const PARSE_STATES: ParseState[] = ['queued', 'fetching', 'parsed', 'failed'];

function tags(v: unknown): ArticleTag[] {
	if (!Array.isArray(v)) return [];
	return v.map(obj)
		.filter((t) => typeof t.name === 'string')
		.map((t) => ({ id: str(t.id) ?? '', name: t.name as string }));
}

export function parseSummary(raw: unknown): ArticleSummary {
	const a = obj(raw);
	const id = str(a.id);
	if (!id) throw new Error('Screvi returned an article without an id.');
	const parseState = PARSE_STATES.includes(a.parse_state as ParseState) ? a.parse_state as ParseState : 'parsed';
	return {
		id: id as ArticleId,
		title: str(a.title),
		author: str(a.author),
		url: str(a.url) ?? '',
		excerpt: str(a.excerpt),
		status: str(a.status) ?? '',
		homeStatus: str(a.home_status) ?? '',
		favorite: a.favorite === true,
		savedAt: str(a.saved_at) ?? '',
		publishedDate: str(a.published_date),
		updatedAt: str(a.updated_at) ?? '',
		parseState,
		imageUrl: str(a.image_url),
		screviUrl: str(a.screvi_url) ?? `https://app.screvi.com/articles/${id}`,
		highlightCount: num(a.highlight_count) ?? 0,
		wordCount: num(a.word_count),
		readingTimeMinutes: num(a.reading_time_minutes),
		siteName: str(a.site_name),
		sourceDomain: str(a.source_domain),
		note: str(a.note),
		tags: tags(a.tags),
	};
}

export function parsePage(raw: unknown): { articles: ArticleSummary[]; pagination: Pagination } {
	const r = obj(raw);
	if (!Array.isArray(r.data)) throw new Error('Screvi returned an article list without data.');
	const p = obj(r.pagination);
	return {
		articles: r.data.map(parseSummary),
		pagination: {
			page: num(p.page) ?? 1,
			perPage: num(p.per_page) ?? r.data.length,
			total: num(p.total) ?? r.data.length,
			hasMore: p.has_more === true,
		},
	};
}

/** One response of GET /articles/{id}: the body chunk plus where it sits in the whole. */
export interface DetailChunk {
	summary: ArticleSummary;
	content: string | null;
	contentLength: number;
	truncated: boolean;
	pdfUrl: string | null;
	parseError: string | null;
	summaryText: string | null;
	highlights: ArticleHighlight[];
}

export function parseDetailChunk(raw: unknown): DetailChunk {
	const d = obj(obj(raw).data);
	const highlights = Array.isArray(d.highlights) ? d.highlights.map(obj) : [];
	return {
		summary: parseSummary(d),
		content: str(d.content),
		contentLength: num(d.content_length) ?? 0,
		truncated: d.content_truncated === true,
		pdfUrl: str(d.pdf_url),
		parseError: str(d.parse_error),
		summaryText: str(d.summary),
		highlights: highlights
			.filter((h) => typeof h.id === 'string' && h.deleted !== true)
			.map((h) => ({
				id: h.id as string,
				content: str(h.content) ?? '',
				note: str(h.note),
				createdAt: str(h.created_at),
				tags: tags(h.tags),
			})),
	};
}

/** Classify a fully fetched article. A null body is only "pending" when nothing else explains it. */
export function classifyBody(chunk: DetailChunk, html: string | null): ArticleBody {
	const state = chunk.summary.parseState;
	if (state === 'queued' || state === 'fetching') return { kind: 'pending' };
	if (html !== null && html.length > 0) return { kind: 'html', html };
	if (chunk.pdfUrl) return { kind: 'pdf', pdfUrl: chunk.pdfUrl };
	if (state === 'failed') return { kind: 'failed', reason: chunk.parseError ?? 'Screvi could not extract this page.' };
	return { kind: 'pending' };
}

export function toDetail(chunk: DetailChunk, body: ArticleBody): ArticleDetail {
	return { ...chunk.summary, body, summary: chunk.summaryText, highlights: chunk.highlights };
}
