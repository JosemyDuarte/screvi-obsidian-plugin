import { buildFrontmatter, type NoteProperties } from '../frontmatter';
import { regionText, updateRegion, type RegionUpdate } from './region';
import type { ArticleId } from './types';

/**
 * Whole-note operations on text. Pure: the sync reads a note, calls these,
 * and writes only when the result differs.
 *
 * Frontmatter: the sync sets its keys when it creates or adopts a note and
 * after that only adds keys that are missing. A value the user changed is
 * never written over.
 */

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const yaml = (v: string) => JSON.stringify(v);

export interface FrontmatterBlock {
	/** Raw text between the --- lines. */
	body: string;
	/** Length of the whole block, fences included. */
	length: number;
	keys: Map<string, string>;
}

export function readFrontmatter(note: string): FrontmatterBlock | null {
	const m = FRONTMATTER.exec(note);
	if (!m) return null;
	const keys = new Map<string, string>();
	for (const line of m[1].split(/\r?\n/)) {
		const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
		if (!kv) continue;
		let value = kv[2].trim();
		if (/^".*"$/.test(value)) {
			try { value = JSON.parse(value) as string; } catch { /* keep raw */ }
		} else if (/^'.*'$/.test(value)) {
			value = value.slice(1, -1).replace(/''/g, "'");
		}
		keys.set(kv[1], value);
	}
	return { body: m[1], length: m[0].length, keys };
}

const ARTICLE_URL = /\/articles\/([0-9a-f-]{36})\b/i;

/** The article a note belongs to: its screvi_id, or the article link the highlight sync wrote. */
export function noteArticleId(note: string): { id: ArticleId; adopted: boolean } | null {
	const fm = readFrontmatter(note);
	if (!fm) return null;
	const own = fm.keys.get('screvi_id');
	if (own) return { id: own as ArticleId, adopted: true };
	const link = ARTICLE_URL.exec(fm.keys.get('screvi') ?? '');
	return link ? { id: link[1] as ArticleId, adopted: false } : null;
}

export interface ArticleProperties extends NoteProperties {
	screvi_id: string;
	saved?: string;
}

const ORDER: (keyof ArticleProperties)[] = ['title', 'author', 'type', 'source', 'screvi', 'screvi_id', 'saved'];

function frontmatterFor(props: ArticleProperties): string {
	const base = buildFrontmatter(props);
	const extra = (['screvi_id', 'saved'] as const)
		.filter((k) => props[k])
		.map((k) => `${k}: ${yaml(props[k] as string)}`);
	if (!base) return `---\n${extra.join('\n')}\n---\n`;
	return base.replace(/---\n$/, `${extra.join('\n')}\n---\n`);
}

/** Add the keys the note lacks. Existing keys, ours or the user's, keep their values. */
export function withMissingKeys(note: string, props: Partial<Record<string, string>>): string {
	const entries = Object.entries(props).filter(([, v]) => typeof v === 'string' && v.trim()) as [string, string][];
	const fm = readFrontmatter(note);
	if (!fm) {
		if (!entries.length) return note;
		return `---\n${entries.map(([k, v]) => `${k}: ${yaml(v)}`).join('\n')}\n---\n${note}`;
	}
	const missing = entries.filter(([k]) => !fm.keys.has(k));
	if (!missing.length) return note;
	const added = missing.map(([k, v]) => `${k}: ${yaml(v)}`).join('\n');
	const head = fm.body.length ? `---\n${fm.body}\n${added}\n---\n` : `---\n${added}\n---\n`;
	return head + note.slice(fm.length);
}

/** Remove one key the sync owns (e.g. screvi_deleted when an article comes back). */
export function withoutKey(note: string, key: string): string {
	const fm = readFrontmatter(note);
	if (!fm || !fm.keys.has(key)) return note;
	const lines = fm.body.split(/\r?\n/);
	const kept: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].startsWith(`${key}:`)) {
			while (i + 1 < lines.length && /^\s+\S|^\s*-\s/.test(lines[i + 1])) i++;
			continue;
		}
		kept.push(lines[i]);
	}
	return `---\n${kept.join('\n')}\n---\n` + note.slice(fm.length);
}

/** A new note: properties, the region, and a heading for the user's own notes outside it. */
export function newNote(id: ArticleId, props: ArticleProperties, rendered: string): string {
	return `${frontmatterFor(props)}${regionText(id, rendered)}\n\n## Notes\n\n`;
}

/** An existing title-keyed note taking on full-text sync: id added, region appended after what is there. */
export function adoptNote(note: string, id: ArticleId, props: ArticleProperties, rendered: string): string {
	const withKeys = withMissingKeys(note, Object.fromEntries(ORDER.map((k) => [k, props[k]])));
	return `${withKeys.replace(/\s*$/, '')}\n\n${regionText(id, rendered)}\n`;
}

export function refreshNote(note: string, id: ArticleId, rendered: string): RegionUpdate {
	return updateRegion(note, id, rendered);
}

/** Whether the highlight sync wrote highlights into this note outside the region (an adopted note). */
export function hasHighlightsOutsideRegion(note: string): boolean {
	const start = note.indexOf('%%screvi:start ');
	const outside = start < 0 ? note : note.slice(0, start) + note.slice(note.lastIndexOf('%%screvi:end '));
	return outside.includes('<!-- screvi-id:');
}
