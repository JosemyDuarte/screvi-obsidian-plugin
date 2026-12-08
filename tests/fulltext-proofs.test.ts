import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { findRegion } from '../src/fulltext/region';
import { readFrontmatter } from '../src/fulltext/note';
import type { StateStore, VaultPort } from '../src/fulltext/sync';
import type { ArticleFilter } from '../src/fulltext/types';
import { FakeScrevi, loadArticles, memoryPort } from './helpers/fakeScrevi';
import { BASE, harness, pluginHelpers } from './helpers/fullTextHarness';
import { MemoryVault } from './helpers/memoryVault';

const TAG = 'tag-74fc26'; // the one real tag in the captured library, scrubbed

/** The captured library with the PDF and the YouTube video also carrying the tag, so tag runs cover them. */
function library() {
	return loadArticles().map((a) => {
		const special = a.pdf_url || String(a.url).includes('youtube.com');
		return special ? { ...a, tags: [{ id: 't', name: TAG, color: '#000' }] } : a;
	});
}

const noteFor = (files: Map<string, string>, id: string) =>
	[...files.entries()].find(([, t]) => readFrontmatter(t)?.keys.get('screvi_id') === id);

/** A note with the inside of its region blanked: everything the sync must never change. */
function outside(note: string, id: string): string {
	const r = findRegion(note, id);
	if (!r) return note;
	// The hash in the end marker describes the inside, so it is part of what the sync owns.
	const end = note.slice(r.innerEnd, r.innerEnd + r.endTokenLength).replace(/ h=[0-9a-f]+%%$/, '%%');
	return note.slice(0, r.innerStart) + end + note.slice(r.innerEnd + r.endTokenLength);
}

async function cleanRun(filter: ArticleFilter = { mode: 'tag', tag: TAG }) {
	const h = harness(filter, new FakeScrevi(library()));
	await h.run();
	return h.snapshot();
}

describe('idempotency', () => {
	it('a second sync makes no vault.create or vault.modify call', async () => {
		const h = harness({ mode: 'all' }, new FakeScrevi(library()));
		await h.run();
		h.vault.creates = 0;
		h.vault.modifies = 0;
		await h.run();
		expect({ creates: h.vault.creates, modifies: h.vault.modifies }).toEqual({ creates: 0, modifies: 0 });
	});

	it('still makes none when the saved progress is lost', async () => {
		const h = harness({ mode: 'all' }, new FakeScrevi(library()));
		await h.run();
		h.store.state = { version: 1, articles: {}, attachments: {} };
		h.vault.creates = 0;
		h.vault.modifies = 0;
		await h.run();
		// Attachments are matched by URL in the saved progress; without it they
		// are downloaded again but find their file already there.
		expect({ creates: h.vault.creates, modifies: h.vault.modifies }).toEqual({ creates: 0, modifies: 0 });
	});
});

describe('edits survive', () => {
	const userText = fc.string({ unit: 'grapheme', maxLength: 40 }).filter((s) => !s.includes('%%screvi:'));

	it('text outside the markers is byte-identical after any re-sync', async () => {
		await fc.assert(fc.asyncProperty(
			fc.nat(), userText, userText, userText, userText, fc.boolean(),
			async (pick, afterProps, onStartLine, afterEnd, atEnd, upstreamChanged) => {
				const server = new FakeScrevi(library());
				const h = harness({ mode: 'tag', tag: TAG }, server);
				await h.run();
				const tagged = server.articles.filter((a) => (a.tags as { name: string }[]).some((t) => t.name === TAG));
				const article = tagged[pick % tagged.length];
				const id = article.id as string;
				const [path, note] = noteFor(h.vault.files, id)!;

				const r = findRegion(note, id)!;
				const startAt = note.lastIndexOf('%%screvi:start', r.innerStart);
				const endAt = r.innerEnd + r.endTokenLength;
				const fm = readFrontmatter(note)!;
				const edited = note.slice(0, fm.length) + afterProps + '\n'
					+ note.slice(fm.length, startAt) + onStartLine + note.slice(startAt, endAt)
					+ afterEnd + note.slice(endAt) + atEnd;
				h.vault.files.set(path, edited);

				if (upstreamChanged) {
					article.updated_at = '2027-01-01T00:00:00.000Z';
					article.content = `<p>Rewritten upstream {{ 7*7 }} 50%% &lt;!-- open</p>${String(article.content ?? '')}`;
				}
				await h.run();
				const after = h.vault.files.get(path)!;
				expect(outside(after, id)).toBe(outside(edited, id));
				if (upstreamChanged && typeof article.content === 'string') {
					expect(findRegion(after, id)!.inner).toContain('Rewritten upstream');
				}
			},
		), { numRuns: 60 });
	});

	it('a region the user edited is left as it is, and reported', async () => {
		await fc.assert(fc.asyncProperty(fc.nat(), userText.filter((s) => s.length > 0), async (pick, insert) => {
			const server = new FakeScrevi(library());
			const h = harness({ mode: 'tag', tag: TAG }, server);
			await h.run();
			const tagged = server.articles.filter((a) => (a.tags as { name: string }[]).some((t) => t.name === TAG));
			const article = tagged[pick % tagged.length];
			const [path, note] = noteFor(h.vault.files, article.id as string)!;
			const r = findRegion(note, article.id as string)!;
			const edited = note.slice(0, r.innerStart) + '\n' + insert + note.slice(r.innerStart);
			h.vault.files.set(path, edited);
			article.updated_at = '2027-01-01T00:00:00.000Z';
			const report = await h.run();
			expect(h.vault.files.get(path)).toBe(edited);
			expect(report.edited).toBe(1);
		}), { numRuns: 25 });
	});
});

class Crash extends Error {}

/** Throws at the k-th write (note create or modify, attachment, progress save). */
function crashingAt(k: number, port: VaultPort, store: StateStore) {
	let n = 0;
	const tick = () => { if (n++ === k) throw new Crash(`stopped at write ${k}`); };
	const p: VaultPort = {
		...port,
		create: async (a, b) => { tick(); return port.create(a, b); },
		modify: async (a, b) => { tick(); return port.modify(a, b); },
		createBinary: async (a, b) => { tick(); return port.createBinary(a, b); },
	};
	const { load, save } = store;
	const s: StateStore = { load: () => load(), save: async (st) => { tick(); return save(st); } };
	return { port: p, store: s, writes: () => n };
}

describe('resume', () => {
	it('stopping at every write point, then syncing again, gives the same vault as one clean run', async () => {
		const clean = await cleanRun();
		let points = 0;
		for (let k = 0; ; k++) {
			const server = new FakeScrevi(library());
			const h = harness({ mode: 'tag', tag: TAG }, server);
			const crash = crashingAt(k, h.port, h.store);
			// Swap the store the harness uses for the crashing one for the first run.
			const realStore = { load: h.store.load, save: h.store.save };
			h.store.load = crash.store.load;
			h.store.save = crash.store.save;
			let crashed = false;
			try { await h.run({}, crash.port); } catch (e) {
				if (!(e instanceof Crash)) throw e;
				crashed = true;
			}
			h.store.load = realStore.load;
			h.store.save = realStore.save;
			if (!crashed) { points = k; break; }
			await h.run();
			expect(h.snapshot(), `stopped at write ${k}`).toEqual(clean);
		}
		expect(points).toBeGreaterThan(30);
	}, 120_000);
});

describe('retries', () => {
	it('429s, 5xx and dropped connections end in the same vault', async () => {
		const clean = await cleanRun();
		const server = new FakeScrevi(library());
		server.faults = [
			{ match: /\/articles\?/, responses: [429, 503] },
			{ match: /\/articles\/[^?]+\?/, responses: [500, 'network', 429, 502, 429] },
		];
		const h = harness({ mode: 'tag', tag: TAG }, server);
		await h.run();
		expect(h.snapshot()).toEqual(clean);
		expect(server.faults.every((f) => f.responses.length === 0)).toBe(true);
	});

	it('a 5xx that outlasts the retries stops the sync, and the next sync finishes it', async () => {
		const clean = await cleanRun();
		const server = new FakeScrevi(library());
		const h = harness({ mode: 'tag', tag: TAG }, server);
		server.faults = [{ match: /\/articles\/[^?]+\?/, responses: Array(20).fill(500) }];
		await h.run().then(() => { throw new Error('expected the sync to stop'); }, (e: Error) => {
			expect(e.message).toMatch(/500/);
		});
		server.faults = [];
		await h.run();
		expect(h.snapshot()).toEqual(clean);
	});

	it('bodies cut into 1,000-character chunks (mid-tag, mid-entity) join into the same notes', async () => {
		const clean = await cleanRun({ mode: 'all' });
		const server = new FakeScrevi(library());
		const h = harness({ mode: 'all' }, server);
		await h.run({}, undefined, 1000);
		expect(h.snapshot()).toEqual(clean);
		expect(server.requests.filter((u) => u.includes('offset=')).length).toBeGreaterThan(500);
	});

	it('articles still queued or fetching get no note, then the right one once parsed', async () => {
		const clean = await cleanRun();
		const articles = library();
		const server = new FakeScrevi(articles);
		const tagged = server.articles.filter((a) => (a.tags as { name: string }[]).some((t) => t.name === TAG));
		const originals = tagged.slice(0, 2).map((a) => ({ ...a }));
		tagged[0].parse_state = 'queued';
		tagged[0].content = null;
		tagged[1].parse_state = 'fetching';
		tagged[1].content = null;
		const h = harness({ mode: 'tag', tag: TAG }, server);
		const first = await h.run();
		expect(first.pending).toBe(2);
		expect(noteFor(h.vault.files, String(tagged[0].id))).toBeUndefined();
		Object.assign(tagged[0], originals[0]);
		Object.assign(tagged[1], originals[1]);
		await h.run();
		expect(h.snapshot()).toEqual(clean);
	});
});

describe('counts', () => {
	const filters: ArticleFilter[] = [
		{ mode: 'all' },
		{ mode: 'tag', tag: TAG },
		{ mode: 'has_highlights' },
		{ mode: 'home_status', homeStatus: 'archive' },
		{ mode: 'home_status', homeStatus: 'inbox' },
		{ mode: 'query', query: `tag=${TAG}&home_status=archive&nonsense=1` },
	];
	for (const filter of filters) {
		it(`notes equal pagination.total for ${JSON.stringify(filter)}`, async () => {
			const server = new FakeScrevi(library());
			const h = harness(filter, server);
			await h.run();
			const params = new URLSearchParams({ per_page: '1' });
			if (filter.mode === 'tag') params.set('tag', filter.tag);
			if (filter.mode === 'has_highlights') params.set('has_highlights', 'true');
			if (filter.mode === 'home_status') params.set('home_status', filter.homeStatus);
			if (filter.mode === 'query') { params.set('tag', TAG); params.set('home_status', 'archive'); }
			const res = await server.transport({ url: `https://api.screvi.com/api/v1/articles?${params}`, headers: {} });
			const total = (res.json as { pagination: { total: number } }).pagination.total;
			const notes = [...h.vault.files.keys()].filter((p) => p.endsWith('.md'));
			expect(notes.length).toBe(total);
		});
	}
});

describe('notes the highlight sync wrote earlier', () => {
	it('are adopted in place by their article id: no second note, highlights kept once', async () => {
		const server = new FakeScrevi(library());
		const article = server.articles.find((a) => !a.pdf_url && (a.tags as { name: string }[]).some((t) => t.name === TAG))!;
		const vault = new MemoryVault();
		const plugin = pluginHelpers();
		(plugin as unknown as { app: unknown }).app = { vault };
		plugin.settings.defaultFolder = BASE;
		plugin.settings.syncedCategories = { books: true, posts: true, articles: true, documents: true, youtube: true, personalNotes: true };
		await plugin.processHighlights([{
			id: 'hl-1', content: 'A line worth keeping', date: '2026-01-01T00:00:00Z',
			source: 'An older title', sourceType: 'article', article_id: article.id as string, source_id: null,
			source_url: 'https://example.com/old',
		}]);
		const before = [...vault.files.keys()];
		expect(before).toEqual([`${BASE}/Articles/An older title.md`]);

		const h = harness({ mode: 'tag', tag: TAG }, server, vault);
		await h.run();
		const note = vault.files.get(before[0])!;
		expect(readFrontmatter(note)!.keys.get('screvi_id')).toBe(article.id);
		expect(note.split('A line worth keeping').length - 1).toBe(1);
		expect(findRegion(note, article.id as string)!.inner).not.toContain('## Highlights');
		expect([...vault.files.values()].filter((t) => t.includes(`screvi_id: "${String(article.id)}"`)).length).toBe(1);

		vault.creates = 0;
		vault.modifies = 0;
		await h.run();
		expect({ creates: vault.creates, modifies: vault.modifies }).toEqual({ creates: 0, modifies: 0 });
	});
});

describe('deleted articles', () => {
	it('keep their note, gain screvi_deleted once, and an article leaving the filter is not deleted', async () => {
		const server = new FakeScrevi(library());
		const h = harness({ mode: 'tag', tag: TAG }, server);
		await h.run();
		const tagged = server.articles.filter((a) => (a.tags as { name: string }[]).some((t) => t.name === TAG));
		const gone = tagged[0];
		const untagged = tagged[1];
		server.articles = server.articles.filter((a) => a !== gone);
		untagged.tags = [];
		const before = new Map(h.vault.files);
		const report = await h.run();
		expect(report.deleted).toBe(1);
		const [path, note] = noteFor(h.vault.files, String(gone.id))!;
		expect(readFrontmatter(note)!.keys.get('screvi_deleted')).toBe('2026-12-08');
		expect(note.replace(/screvi_deleted: "2026-12-08"\n/, '')).toBe(before.get(path));
		const [untaggedPath] = noteFor(h.vault.files, String(untagged.id))!;
		expect(h.vault.files.get(untaggedPath)).toBe(before.get(untaggedPath));

		h.vault.modifies = 0;
		await h.run();
		expect(h.vault.modifies).toBe(0);
	});
});

describe('templates', () => {
	it('never run text from an article body, and accept Omnivore-style {{{content}}}', async () => {
		const articles = library();
		const server = new FakeScrevi(articles);
		const target = server.articles.find((a) => typeof a.content === 'string')!;
		target.content = '<p>{{ 7*7 }} {% for x in [1,2] %}LOOP{% endfor %} {# c #} %%screvi:end x%% --- [[Link]] $5 and $6 &lt;script&gt;</p>';
		const h = harness({ mode: 'all' }, server);
		await h.run({ template: '# {{{title}}}\n\n{{{content}}}' });
		const [, note] = noteFor(h.vault.files, String(target.id))!;
		const inner = findRegion(note, String(target.id))!.inner;
		expect(inner).toContain('{{ 7\\*7 }}');
		expect(inner).toContain('{% for x in \\[1,2\\] %}LOOP{% endfor %}');
		expect(inner).not.toContain('49');
		expect(inner).toContain('\\%\\%screvi:end x\\%\\%');
		expect(inner).toContain('\\[\\[Link\\]\\]');
		expect(inner).toContain('\\$5 and \\$6');
		expect(inner).toContain('&lt;script>');
	});
});
