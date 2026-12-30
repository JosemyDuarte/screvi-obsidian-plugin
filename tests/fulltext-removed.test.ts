import { describe, expect, it } from 'vitest';
import type ScreviSyncPlugin from '../main';
import type { ScreviHighlight } from '../src/api';
import { readFrontmatter } from '../src/fulltext/note';
import { isSkipped, parseSkipHosts } from '../src/fulltext/skip';
import { BASE, harness, pluginHelpers, type Harness } from './helpers/fullTextHarness';

const notes = (h: Harness) => [...h.vault.files.keys()].filter((p) => p.endsWith('.md'));
const idOf = (h: Harness, path: string) => readFrontmatter(h.vault.files.get(path)!)!.keys.get('screvi_id')!;

describe('notes the user deleted', () => {
	it('are not written again: not by a sync, a forced sync, or an upstream change', async () => {
		const h = harness();
		await h.run();
		const [path] = notes(h);
		const id = idOf(h, path);
		const count = notes(h).length;
		h.vault.remove(path);

		const report = await h.run();
		expect(report.removed).toBe(1);
		expect(h.store.state.articles[id].status).toBe('removed');
		h.server.articles.find((a) => a.id === id)!.updated_at = '2027-01-01T00:00:00.000Z';
		expect((await h.run()).removed).toBe(0);
		await h.run({ force: true });
		expect(notes(h).length).toBe(count - 1);
		expect(h.vault.files.has(path)).toBe(false);
	});

	it('take updates again when the user puts the file back', async () => {
		const h = harness();
		await h.run();
		const [path] = notes(h);
		const text = h.vault.files.get(path)!;
		const id = idOf(h, path);
		h.vault.remove(path);
		await h.run();
		await h.vault.create(path, text);
		await h.run();
		expect(h.store.state.articles[id]).toMatchObject({ path, status: 'synced' });
		expect(h.vault.files.get(path)).toBe(text);
	});

	it('are not asked about again once the article is gone from Screvi too', async () => {
		const h = harness();
		await h.run();
		const [path] = notes(h);
		const id = idOf(h, path);
		h.vault.remove(path);
		await h.run();
		h.server.articles = h.server.articles.filter((a) => a.id !== id);
		h.server.requests = [];
		const report = await h.run();
		expect(report.deleted).toBe(0);
		expect(h.server.requests.some((u) => u.includes(id))).toBe(false);
	});

	it('are not taken for deleted after the base folder setting changes', async () => {
		const h = harness();
		await h.run();
		const count = notes(h).length;
		const report = await h.run({ baseFolder: 'Elsewhere' });
		expect(report.removed).toBe(0);
		expect(notes(h).filter((p) => p.startsWith('Elsewhere/')).length).toBe(count);
	});

	it('come back when the user asks, even from a skipped site, and new highlights alone do not bring them back', async () => {
		const h = harness();
		await h.run();
		const [path] = notes(h);
		const id = idOf(h, path);
		const skipHosts = parseSkipHosts(String(h.server.articles.find((a) => a.id === id)!.url));
		h.vault.remove(path);
		await h.run();

		const plugin = pluginHelpers() as ScreviSyncPlugin & Record<string, unknown>;
		Object.assign(plugin, {
			fullTextActive: () => true,
			fullTextStore: () => h.store,
			syncFullTextNow: () => h.run({ skipHosts }),
		});
		const highlight = { id: 'hl', content: 'x', article_id: id } as unknown as ScreviHighlight;
		expect(await plugin.handOffToFullText([highlight])).toEqual([]);

		await plugin.restoreRemovedNotes([id]);
		expect(h.vault.files.has(path)).toBe(true);
	});
});

describe('skipped sites', () => {
	it('match the exact host, however the setting is typed', () => {
		const hosts = parseSkipHosts('TLDR.tech, https://www.tldrnewsletter.com/signup\n');
		expect(isSkipped('newsletter://tldrnewsletter.com/mid-0100%40example', hosts)).toBe(true);
		expect(isSkipped('https://www.tldr.tech/tech/2026-11-13', hosts)).toBe(true);
		// Someone else's article, saved through a link in the newsletter.
		expect(isSkipped('https://tracking.tldrnewsletter.com/CL0/https:%2F%2Fexample.com', hosts)).toBe(false);
		expect(isSkipped('https://example.com/?utm_source=tldr.tech', hosts)).toBe(false);
		expect(isSkipped('', parseSkipHosts(' , '))).toBe(false);
	});

	it('get no note and no request for their text, and the rest sync', async () => {
		const h = harness();
		const target = h.server.articles[0];
		target.url = 'newsletter://tldrnewsletter.com/mid-1';
		await h.run({ skipHosts: parseSkipHosts('tldrnewsletter.com') });
		expect(notes(h).length).toBe(h.server.articles.length - 1);
		expect(h.server.requests.some((u) => u.includes(String(target.id)))).toBe(false);
		expect(h.store.state.articles[String(target.id)]).toBeUndefined();
	});

	it('keep updating a note that is already here', async () => {
		const h = harness();
		const target = h.server.articles.find((a) => typeof a.content === 'string')!;
		target.url = 'https://tldr.tech/tech/1';
		await h.run();
		target.updated_at = '2027-01-01T00:00:00.000Z';
		target.content = '<p>Rewritten upstream</p>';
		const report = await h.run({ skipHosts: parseSkipHosts('tldr.tech') });
		expect(report.updated).toBe(1);
		expect(notes(h).every((p) => p.startsWith(`${BASE}/`))).toBe(true);
	});
});
