/** A Screvi article id (a UUID). Branded so it is never mixed up with a highlight or source id. */
export type ArticleId = string & { readonly __brand: 'ArticleId' };

export type ParseState = 'queued' | 'fetching' | 'parsed' | 'failed';
export type HomeStatus = 'inbox' | 'later' | 'archive';

export interface ArticleTag {
	id: string;
	name: string;
}

/** One row of GET /api/v1/articles, parsed at the boundary. */
export interface ArticleSummary {
	id: ArticleId;
	title: string | null;
	author: string | null;
	url: string;
	excerpt: string | null;
	status: string;
	homeStatus: string;
	favorite: boolean;
	savedAt: string;
	publishedDate: string | null;
	updatedAt: string;
	parseState: ParseState;
	imageUrl: string | null;
	screviUrl: string;
	highlightCount: number;
	wordCount: number | null;
	readingTimeMinutes: number | null;
	siteName: string | null;
	sourceDomain: string | null;
	note: string | null;
	tags: ArticleTag[];
}

export interface ArticleHighlight {
	id: string;
	content: string;
	note: string | null;
	createdAt: string | null;
	tags: ArticleTag[];
}

/**
 * What GET /api/v1/articles/{id} says about the body. Observed shapes:
 * HTML for web pages and YouTube transcripts; content null with a pdf_url for
 * PDFs (parse_state is already "parsed"); content null while queued/fetching.
 */
export type ArticleBody =
	| { kind: 'html'; html: string }
	| { kind: 'pdf'; pdfUrl: string }
	| { kind: 'failed'; reason: string }
	| { kind: 'pending' };

export interface ArticleDetail extends ArticleSummary {
	body: ArticleBody;
	summary: string | null;
	highlights: ArticleHighlight[];
}

export interface Pagination {
	page: number;
	perPage: number;
	total: number;
	hasMore: boolean;
}

/** Server-side list filter. `query` carries extra allow-listed parameters (Omnivore's customQuery). */
export type ArticleFilter =
	| { mode: 'all' }
	| { mode: 'tag'; tag: string }
	| { mode: 'has_highlights' }
	| { mode: 'home_status'; homeStatus: HomeStatus }
	| { mode: 'query'; query: string };

/** What the sync remembers about one article between runs. Losing it costs requests, never correctness. */
export interface ArticleRecord {
	path: string;
	/** Fields of the list row that change what the note says; '' forces a refetch. */
	fingerprint: string;
	/** 'deleted': gone from Screvi, note kept. 'removed': the user deleted the note, so it is not written again. */
	status: 'synced' | 'pending' | 'edited' | 'detached' | 'deleted' | 'removed';
}

export interface FullTextState {
	version: 1;
	articles: Record<string, ArticleRecord>;
	/** Remote URL → vault path, or the time a download failed (not retried until a forced sync). */
	attachments: Record<string, string | { failedAt: string }>;
}

export const emptyState = (): FullTextState => ({ version: 1, articles: {}, attachments: {} });
