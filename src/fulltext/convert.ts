/**
 * Article HTML → Obsidian markdown.
 *
 * The converter itself is Obsidian's htmlToMarkdown (injected, so tests can
 * stand in another). Around it, a pre-pass fixes what it loses and a post-pass
 * neutralises text that Obsidian would read as syntax. Measured on 49 real
 * bodies: <pre> with no <code> lost its formatting (27 blocks), prose like
 * "[[Special:…]]" became wikilinks, "<script>" in a sentence stayed a live tag,
 * and in Live Preview a stray "%%" or "<!--" turned the rest of the note,
 * the user's own text included, into a comment.
 */

export interface ConvertDeps {
	parseHtml(html: string): Document;
	toMarkdown(root: HTMLElement): string;
}

// Placeholders put into prose text nodes before conversion and swapped for
// escaped markdown after it. Converters pass private-use characters through.
const LT = '';
const PERCENTS = '';
const BRACKETS = '';
const DOLLAR = '';
const PLACEHOLDERS = /[-]/g;

const FENCE = /^\s{0,3}(```|~~~)/;

/** Every remote image the body references, in document order. */
export function imageUrls(html: string, deps: ConvertDeps): string[] {
	const doc = deps.parseHtml(html);
	const urls: string[] = [];
	doc.querySelectorAll('img[src]').forEach((img) => {
		const src = img.getAttribute('src') ?? '';
		if (/^https?:\/\//i.test(src) && !urls.includes(src)) urls.push(src);
	});
	return urls;
}

function inCode(node: Node): boolean {
	for (let n: Node | null = node.parentNode; n; n = n.parentNode) {
		const name = (n as Element).nodeName;
		if (name === 'PRE' || name === 'CODE') return true;
	}
	return false;
}

function prepare(doc: Document, localImage: (url: string) => string | null) {
	doc.querySelectorAll('script, style, noscript, template').forEach((el) => el.remove());

	// YouTube bodies carry an empty <div data-youtube-video-id>; make it an embed.
	doc.querySelectorAll('[data-youtube-video-id]').forEach((el) => {
		const id = el.getAttribute('data-youtube-video-id') ?? '';
		if (!/^[\w-]{6,20}$/.test(id)) { el.remove(); return; }
		const p = doc.createElement('p');
		const img = doc.createElement('img');
		img.setAttribute('src', `https://www.youtube.com/watch?v=${id}`);
		p.appendChild(img);
		el.replaceWith(p);
	});

	// <pre> without <code> is not a code block to either converter.
	doc.querySelectorAll('pre').forEach((pre) => {
		if (pre.querySelector('code')) return;
		const code = doc.createElement('code');
		code.textContent = pre.textContent ?? '';
		pre.replaceChildren(code);
	});

	doc.querySelectorAll('img').forEach((img) => {
		img.removeAttribute('srcset');
		const src = img.getAttribute('src') ?? '';
		const local = localImage(src);
		if (local) img.setAttribute('src', encodeURI(local));
	});

	const walker = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
	const texts: Text[] = [];
	while (walker.nextNode()) texts.push(walker.currentNode as Text);
	for (const t of texts) {
		if (inCode(t)) continue;
		const v = t.data
			.replace(PLACEHOLDERS, '�')
			.replace(/</g, LT)
			.replace(/%%/g, PERCENTS)
			.replace(/\[\[/g, BRACKETS)
			.replace(/\$/g, DOLLAR);
		if (v !== t.data) t.data = v;
	}
}

function closeFences(md: string): string {
	let open = false;
	for (const line of md.split('\n')) if (FENCE.test(line)) open = !open;
	return open ? `${md}\n\`\`\`` : md;
}

/** Markdown for an article body. `localImage` maps a remote image URL to its vault path, if downloaded. */
export function convertBody(html: string, deps: ConvertDeps, localImage: (url: string) => string | null = () => null): string {
	const doc = deps.parseHtml(html);
	prepare(doc, localImage);
	const md = deps.toMarkdown(doc.body)
		.replace(//g, '&lt;')
		.replace(//g, '\\%\\%')
		.replace(//g, '\\[\\[')
		.replace(//g, '\\$')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
	return closeFences(md);
}

/**
 * The same neutralising for short plain strings that go into a note (titles,
 * highlight text, notes): they never pass through the HTML pre-pass.
 */
export function escapeInline(text: string): string {
	return text.replace(/%%/g, '\\%\\%').replace(/<!--/g, '&lt;!--');
}
