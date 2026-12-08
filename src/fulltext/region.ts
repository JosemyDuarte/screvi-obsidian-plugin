/**
 * The managed region of a note: the only text the sync ever rewrites.
 *
 *   %%screvi:start <id>%%
 *   …rendered template…
 *   %%screvi:end <id> h=<hash>%%
 *
 * The end marker carries a hash of what the sync last wrote between the
 * markers, in the same file write, so the note itself says whether the user
 * has edited the region since. Only the text strictly between the two markers
 * is replaced: anything typed on a marker line, before the start marker or
 * after the end marker, stays put.
 */

/** cyrb53: a fast 53-bit string hash. Enough to notice an edit, not a security boundary. */
export function hash(text: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

const startToken = (id: string) => `%%screvi:start ${id}%%`;
const endPattern = (id: string) => new RegExp(`%%screvi:end ${id.replace(/[^\w-]/g, '')}(?: h=([0-9a-f]+))?%%`, 'g');

export interface FoundRegion {
	/** Index just past the start token. */
	innerStart: number;
	/** Index of the end token. */
	innerEnd: number;
	endTokenLength: number;
	inner: string;
	/** The hash the end marker carries; null when it has none. */
	writtenHash: string | null;
}

export function findRegion(note: string, id: string): FoundRegion | null {
	const s = note.indexOf(startToken(id));
	if (s < 0) return null;
	const innerStart = s + startToken(id).length;
	// The last end marker: a quoted copy of the marker cannot appear inside,
	// because synced text has every %% escaped.
	let last: RegExpExecArray | null = null;
	const re = endPattern(id);
	re.lastIndex = innerStart;
	for (let m = re.exec(note); m; m = re.exec(note)) last = m;
	if (!last) return null;
	return {
		innerStart,
		innerEnd: last.index,
		endTokenLength: last[0].length,
		inner: note.slice(innerStart, last.index),
		writtenHash: last[1] ?? null,
	};
}

/** The region text for a rendered template, markers included. */
export function regionText(id: string, rendered: string): string {
	const inner = `\n${rendered.trim()}\n`;
	return `${startToken(id)}${inner}%%screvi:end ${id} h=${hash(inner)}%%`;
}

export type RegionUpdate =
	| { kind: 'unchanged' }
	| { kind: 'edited' }
	| { kind: 'missing' }
	| { kind: 'replace'; note: string };

/**
 * The note with its region swapped for a new rendering, or why not.
 * "edited": the text between the markers no longer matches the hash the sync
 * wrote, so the user changed it and the sync must leave it alone.
 */
export function updateRegion(note: string, id: string, rendered: string): RegionUpdate {
	const found = findRegion(note, id);
	if (!found) return { kind: 'missing' };
	const next = regionText(id, rendered);
	const current = note.slice(found.innerStart - startToken(id).length, found.innerEnd + found.endTokenLength);
	if (current === next) return { kind: 'unchanged' };
	if (found.writtenHash !== hash(found.inner)) return { kind: 'edited' };
	return {
		kind: 'replace',
		note: note.slice(0, found.innerStart - startToken(id).length) + next + note.slice(found.innerEnd + found.endTokenLength),
	};
}
