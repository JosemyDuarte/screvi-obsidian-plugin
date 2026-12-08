import type { ArticleDetail, ArticleFilter, ArticleId, ArticleSummary, Pagination } from './types';
import { classifyBody, parseDetailChunk, parsePage, toDetail } from './parse';

export interface HttpResponse {
	status: number;
	headers: Record<string, string>;
	json: unknown;
}
export type Transport = (req: { url: string; headers: Record<string, string> }) => Promise<HttpResponse>;

export interface Clock {
	now(): number;
	sleep(ms: number): Promise<void>;
}

/**
 * Client-side token bucket. The server allows 100 requests per fixed 60 s
 * window per key (ratelimit-policy: 100;w=60); 10 + 85/min stays under it
 * with room for the highlight sync, which shares the key.
 */
export class TokenBucket {
	private tokens: number;
	private last: number;
	constructor(private clock: Clock, private capacity = 10, private perMinute = 85) {
		this.tokens = capacity;
		this.last = clock.now();
	}
	async take(): Promise<void> {
		for (;;) {
			const now = this.clock.now();
			this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 60_000) * this.perMinute);
			this.last = now;
			if (this.tokens >= 1) {
				this.tokens -= 1;
				return;
			}
			await this.clock.sleep(Math.ceil(((1 - this.tokens) / this.perMinute) * 60_000));
		}
	}
	/** The server's own count says the window is nearly spent: wait for it to reset. */
	drain() {
		this.tokens = 0;
	}
}

export const MAX_CHARS = 100_000;
const PER_PAGE = 100;
const MAX_ATTEMPTS = 6;
const LOW_REMAINING = 3;

const FILTER_PARAMS = ['status', 'home_status', 'favorite', 'has_highlights', 'tag', 'q', 'saved_since', 'saved_before'];

/** Query parameters for a filter. Unknown keys in a custom query are dropped, not sent. */
export function filterParams(filter: ArticleFilter): Record<string, string> {
	switch (filter.mode) {
		case 'all': return {};
		case 'tag': return { tag: filter.tag };
		case 'has_highlights': return { has_highlights: 'true' };
		case 'home_status': return { home_status: filter.homeStatus };
		case 'query': {
			const out: Record<string, string> = {};
			for (const [k, v] of new URLSearchParams(filter.query.trim().replace(/^\?/, ''))) {
				if (FILTER_PARAMS.includes(k) && v) out[k] = v;
			}
			return out;
		}
	}
}

export class ArticlesClient {
	constructor(
		private transport: Transport,
		private apiKey: string,
		private clock: Clock,
		private bucket: TokenBucket = new TokenBucket(clock),
		private maxChars = MAX_CHARS,
		private baseUrl = 'https://api.screvi.com/api/v1',
	) {}

	/** One GET, throttled, retried on 429 and 5xx. Returns null on 404. */
	private async get(path: string, params: Record<string, string>): Promise<unknown> {
		const url = new URL(this.baseUrl + path);
		for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
		for (let attempt = 1; ; attempt++) {
			await this.bucket.take();
			let res: HttpResponse;
			try {
				res = await this.transport({ url: url.toString(), headers: { 'X-API-Key': this.apiKey } });
			} catch (e) {
				if (attempt >= MAX_ATTEMPTS) throw e;
				await this.clock.sleep(1000 * 2 ** attempt);
				continue;
			}
			const remaining = Number(res.headers['ratelimit-remaining']);
			if (Number.isFinite(remaining) && remaining <= LOW_REMAINING) this.bucket.drain();
			if (res.status === 404) return null;
			if (res.status === 401) throw new Error('Screvi rejected the API key (401). Copy it again from Screvi → Settings → API.');
			if (res.status === 403) throw new Error('Screvi refused the request (403). The account may be read-only because the subscription lapsed.');
			if (res.status === 429 || res.status >= 500) {
				if (attempt >= MAX_ATTEMPTS) throw new Error(`Screvi API request failed (${res.status}) after ${attempt} attempts.`);
				const retryAfter = Number(res.headers['retry-after'] ?? res.headers['ratelimit-reset']);
				const wait = res.status === 429 && Number.isFinite(retryAfter) ? retryAfter * 1000 : 1000 * 2 ** attempt;
				if (res.status === 429) this.bucket.drain();
				await this.clock.sleep(wait);
				continue;
			}
			if (res.status < 200 || res.status >= 300) throw new Error(`Screvi API request failed (${res.status}).`);
			return res.json;
		}
	}

	/**
	 * Every article matching the filter, oldest save first, so an article saved
	 * during the walk lands on a later page instead of shifting earlier ones.
	 */
	async listAll(filter: ArticleFilter): Promise<{ articles: ArticleSummary[]; total: number }> {
		const articles = new Map<string, ArticleSummary>();
		let last: Pagination | null = null;
		for (let page = 1; page <= 10_000; page++) {
			const raw = await this.get('/articles', {
				...filterParams(filter),
				per_page: String(PER_PAGE),
				page: String(page),
				sort_by: 'saved_at',
				order: 'asc',
			});
			const { articles: rows, pagination } = parsePage(raw);
			for (const a of rows) articles.set(a.id, a);
			last = pagination;
			if (!pagination.hasMore) break;
		}
		return { articles: [...articles.values()], total: last?.total ?? articles.size };
	}

	/**
	 * One article with its whole body: follows offset until content_truncated is
	 * false, then joins the chunks (they are cut at raw offsets, mid-tag included).
	 * Returns null when the article no longer exists.
	 */
	async fetchArticle(id: ArticleId): Promise<ArticleDetail | null> {
		for (let restart = 0; restart < 3; restart++) {
			const first = await this.get(`/articles/${id}`, { format: 'html', max_chars: String(this.maxChars) });
			if (first === null) return null;
			const head = parseDetailChunk(first);
			let chunk = head;
			const parts = [head.content ?? ''];
			let offset = parts[0].length;
			const total = head.contentLength;
			let changed = false;
			while (chunk.truncated) {
				const next = await this.get(`/articles/${id}`, { format: 'html', max_chars: String(this.maxChars), offset: String(offset) });
				if (next === null) return null;
				chunk = parseDetailChunk(next);
				// The body changed under us (a re-parse): start again from the top.
				if (chunk.contentLength !== total || !chunk.content) { changed = true; break; }
				parts.push(chunk.content);
				offset += chunk.content.length;
			}
			if (changed) continue;
			const html = head.content === null ? null : parts.join('');
			return toDetail(head, classifyBody(head, html));
		}
		throw new Error(`The body of article ${id} kept changing while it was fetched.`);
	}
}
