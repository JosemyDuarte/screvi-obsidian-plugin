// Turn raw captures (.screvi-raw/) into committable fixtures
// (tests/fixtures/screvi/). Keeps every structural property the sync and the
// converters depend on (HTML tags, whitespace, markdown-significant
// punctuation, lengths, flags, timestamps) and replaces what identifies the
// account or reproduces someone else's writing: ids, letters and digits of
// text, URLs, titles, tags, notes.
//
//   node scripts/screvi-scrub.mjs [rawDir] [outDir]
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join, dirname, extname } from 'node:path';

const RAW = process.argv[2] ?? '.screvi-raw';
const OUT = process.argv[3] ?? 'tests/fixtures/screvi';

const h = (s) => createHash('sha256').update('screvi-fixture:' + s).digest('hex');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const fakeUuid = (u) => {
	const x = h(u);
	return `${x.slice(0, 8)}-${x.slice(8, 12)}-4${x.slice(13, 16)}-8${x.slice(17, 20)}-${x.slice(20, 32)}`;
};

const LOWER = 'loremipsumdolorsitametconsecteturadipiscingelitseddoeiusmodtempor';
// Letters become lorem letters of the same case; digits become 0-9 by hash.
// Punctuation, whitespace and markdown syntax characters stay as they are.
function filler(text, seed) {
	let out = '';
	let i = parseInt(h(seed).slice(0, 6), 16);
	for (const ch of text) {
		if (/\p{Lu}/u.test(ch)) out += LOWER[i++ % LOWER.length].toUpperCase();
		else if (/\p{L}/u.test(ch)) out += LOWER[i++ % LOWER.length];
		else if (/\p{N}/u.test(ch)) out += String(i++ % 10);
		else out += ch;
	}
	return out;
}

function fakeUrl(url) {
	if (!url) return url;
	// The host is what marks a video as YouTube; keep it, fake the video id.
	if (/^https?:\/\/(?:www\.|m\.)?(?:youtube\.com|youtu\.be)\//i.test(url)) {
		return `https://www.youtube.com/watch?v=${h(url).slice(0, 11)}`;
	}
	let ext = '';
	try { ext = extname(new URL(url, 'https://x').pathname).slice(0, 6); } catch { /* keep empty */ }
	return `https://example.com/${h(url).slice(0, 12)}${ext}`;
}

const ATTR = /(\s(?:href|src|srcset|alt|title|poster|cite|id|class|name|aria-label|data-[a-z-]+)=)("([^"]*)"|'([^']*)')/gi;
// Heading slugs and class names repeat the article's words. Ids keep a
// footnote-ish prefix and stay consistent with their #fragment links.
const fakeId = (v) => `${(v.match(/^(fn|footnote|note|ref)/i) || ['id'])[0]}-${h(v).slice(0, 8)}`;
const keepClass = (v) => v.split(/\s+/).filter((c) => /^(language-|lang-|footnote|hljs|yt-)/.test(c)).join(' ');
function scrubHtml(html, seed) {
	if (html == null) return html;
	let n = 0;
	return html.replace(/(<[^>]*>)|([^<]+)/g, (m, tag, text) => {
		if (tag) {
			return tag.replace(ATTR, (_a, name, _q, dq, sq) => {
				const v = dq ?? sq;
				const lower = name.toLowerCase();
				if (/\sid=|\sname=/.test(lower)) return `${name}"${fakeId(v)}"`;
				if (/\sclass=/.test(lower)) return `${name}"${keepClass(v)}"`;
				if (/href/.test(lower) && v.startsWith('#')) return `${name}"#${fakeId(v.slice(1))}"`;
				const nv = /href|src|poster|cite/.test(lower) && !v.startsWith('#')
					? (lower.includes('srcset') ? v.split(',').map((p) => { const [u, w] = p.trim().split(/\s+/); return `${fakeUrl(u)}${w ? ' ' + w : ''}`; }).join(', ') : fakeUrl(v))
					: filler(v, seed + n++);
				return `${name}"${nv}"`;
			});
		}
		// Keep character references (&amp; &#8217;) intact; fill the rest.
		return text.split(/(&#?[a-z0-9]+;)/i).map((p, i) => i % 2 ? p : filler(p, seed + n++)).join('');
	});
}

const TEXT_FIELDS = ['title', 'author', 'excerpt', 'note', 'summary', 'parse_error', 'site_name', 'content', 'name', 'text'];
const URL_FIELDS = ['url', 'canonical_url', 'image_url', 'pdf_url', 'epub_url', 'source_url', 'cover', 'image'];

function scrubValue(key, value, seed, ctx) {
	if (typeof value === 'string') {
		if (key === 'content' && ctx.format === 'html') return scrubHtml(value, seed);
		if (key === 'screvi_url') return value.replace(UUID, fakeUuid);
		if (key === 'source_domain') return value && !/(^|\.)youtube\.com$/.test(value) ? `${h(value).slice(0, 8)}.example.com` : value;
		if (URL_FIELDS.includes(key)) return fakeUrl(value);
		if (key === 'color') return value;
		// One real tag gets one fake name everywhere, so tag filters still match.
		if (key === 'name' && /\/tags\d+\/name$/.test(seed)) return `tag-${h(value).slice(0, 6)}`;
		if (TEXT_FIELDS.includes(key)) return filler(value, seed + key);
		return value.replace(UUID, fakeUuid);
	}
	if (Array.isArray(value)) return value.map((v, i) => scrubValue(key, v, seed + i, ctx));
	if (value && typeof value === 'object') {
		const out = {};
		for (const [k, v] of Object.entries(value)) out[k] = scrubValue(k, v, seed + '/' + k, ctx);
		return out;
	}
	return value;
}

const KEEP_HEADERS = /^(content-type|ratelimit-.*|retry-after|etag|deprecation|cache-control|date)$/;

async function walk(dir) {
	const out = [];
	for (const e of await readdir(dir, { withFileTypes: true })) {
		const p = join(dir, e.name);
		if (e.isDirectory()) out.push(...await walk(p));
		else if (e.name.endsWith('.json')) out.push(p);
	}
	return out;
}

await rm(OUT, { recursive: true, force: true });
// Full bodies first: chunk fixtures are re-cut from the scrubbed full body so
// offsets, content_length and content_truncated stay consistent with it.
const files = (await walk(RAW)).sort((a, b) => Number(a.includes('/chunks/')) - Number(b.includes('/chunks/')));
const fullBodies = new Map();
for (const file of files) {
	const raw = JSON.parse(await readFile(file, 'utf8'));
	const params = raw.request.params;
	const format = params.format ?? (raw.request.path.startsWith('/articles/') ? 'html' : undefined);
	const seed = file.slice(RAW.length);
	const body = scrubValue('', raw.body, seed, { format });
	const d = body?.data;
	if (d && typeof d.content === 'string' && !Array.isArray(d)) {
		const key = `${d.id}.${format}`;
		if (file.includes('/chunks/')) {
			const full = fullBodies.get(key);
			const offset = Number(params.offset ?? 0);
			d.content = full.slice(offset, offset + Number(params.max_chars));
			d.content_length = full.length;
			d.content_offset = offset;
			d.content_truncated = offset + d.content.length < full.length;
		} else {
			d.content_length = d.content.length;
			fullBodies.set(key, d.content);
		}
	}
	const scrubbed = {
		request: { path: raw.request.path.replace(UUID, fakeUuid), params },
		status: raw.status,
		ms: raw.ms,
		headers: Object.fromEntries(Object.entries(raw.headers).filter(([k]) => KEEP_HEADERS.test(k))),
		body,
	};
	const rel = file.slice(RAW.length + 1).replace(UUID, fakeUuid);
	await mkdir(dirname(join(OUT, rel)), { recursive: true });
	await writeFile(join(OUT, rel), JSON.stringify(scrubbed, null, '\t') + '\n');
}
console.log('scrubbed into', OUT);
