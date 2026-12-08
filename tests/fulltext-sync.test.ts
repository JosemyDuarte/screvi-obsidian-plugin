import { describe, expect, it } from 'vitest';
import { harness, BASE } from './helpers/fullTextHarness';

describe('full-text sync over the captured library', () => {
	it('writes one note per article, then nothing on a second sync', async () => {
		const h = harness();
		const first = await h.run();
		const notes = [...h.vault.files.keys()].filter((p) => p.endsWith('.md'));
		expect(notes.length).toBe(h.server.articles.length);
		expect(first.created).toBe(h.server.articles.length);

		h.vault.creates = 0;
		h.vault.modifies = 0;
		const second = await h.run();
		expect({ creates: h.vault.creates, modifies: h.vault.modifies }).toEqual({ creates: 0, modifies: 0 });
		expect(second.unchanged).toBe(h.server.articles.length);
	});

	it('puts YouTube videos in their own folder and embeds the PDF it downloaded', async () => {
		const h = harness();
		await h.run();
		const paths = [...h.vault.files.keys()];
		expect(paths.some((p) => p.startsWith(`${BASE}/YouTube/`))).toBe(true);
		const pdfs = [...h.vault.binaries.keys()].filter((p) => p.endsWith('.pdf'));
		expect(pdfs.length).toBe(1);
		const pdfNote = [...h.vault.files.entries()].find(([, t]) => t.includes(`![[${pdfs[0]}]]`));
		expect(pdfNote).toBeDefined();
	});
});
