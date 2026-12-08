// Read-only capture of raw Screvi v1 responses for fixtures. Not part of the
// plugin build (esbuild bundles main.ts only). Issues GET requests only.
//
//   SCREVI_API_KEY=sk_... node scripts/screvi-capture.mjs [outDir]
//
// Writes unscrubbed responses to outDir (default .screvi-raw/, gitignored).
// Run scripts/screvi-scrub.mjs afterwards to produce committable fixtures.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

const BASE = 'https://api.screvi.com/api/v1';
const KEY = process.env.SCREVI_API_KEY;
const OUT = process.argv[2] ?? '.screvi-raw';
const MIN_GAP_MS = 700;

if (!KEY) throw new Error('Set SCREVI_API_KEY');

// curl rather than fetch: some sandboxes allow only curl out. The key goes in
// on stdin so it never shows in the process list.
function curlGet(url) {
	return new Promise((resolve, reject) => {
		const child = execFile('curl', ['-sS', '-i', '--max-time', '60', '-H', '@-', url],
			{ maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
				if (err) return reject(err);
				const blocks = stdout.split('\r\n\r\n');
				let i = 0;
				while (/^HTTP\/\S+ 1\d\d/.test(blocks[i]) && i < blocks.length - 1) i++;
				const [statusLine, ...lines] = blocks[i].split('\r\n');
				const headers = {};
				for (const l of lines) {
					const c = l.indexOf(':');
					headers[l.slice(0, c).trim().toLowerCase()] = l.slice(c + 1).trim();
				}
				resolve({ status: Number(statusLine.split(' ')[1]), headers, text: blocks.slice(i + 1).join('\r\n\r\n') });
			});
		child.stdin.end(`X-API-Key: ${KEY}\n`);
	});
}

let last = 0;
let requests = 0;
async function get(path, params = {}) {
	const wait = last + MIN_GAP_MS - Date.now();
	if (wait > 0) await new Promise((r) => setTimeout(r, wait));
	last = Date.now();
	const url = new URL(BASE + path);
	for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
	const started = performance.now();
	const res = await curlGet(url.toString());
	const ms = Math.round(performance.now() - started);
	requests++;
	const headers = res.headers;
	let body;
	try { body = JSON.parse(res.text); } catch { body = res.text; }
	if (res.status === 429) {
		const reset = Number(headers['ratelimit-reset'] ?? 60);
		console.error(`429 on ${path}; sleeping ${reset}s`);
		await new Promise((r) => setTimeout(r, reset * 1000));
		return get(path, params);
	}
	return { request: { path, params }, status: res.status, ms, headers, body };
}

async function save(name, value) {
	const file = join(OUT, name);
	await mkdir(join(file, '..'), { recursive: true });
	await writeFile(file, JSON.stringify(value, null, '\t') + '\n');
}

const t0 = Date.now();
await mkdir(OUT, { recursive: true });

// List pages: per_page=100 for the whole set, per_page=20 to keep a multi-page walk.
const all = [];
for (const perPage of [100, 20]) {
	for (let page = 1; ; page++) {
		const r = await get('/articles', { include_deleted: true, per_page: perPage, page });
		await save(`list/per${perPage}-page${page}.json`, r);
		if (perPage === 100) all.push(...(r.body.data ?? []));
		if (!r.body.pagination?.has_more) break;
	}
}
// Without include_deleted, for comparing totals.
await save('list/no-deleted-page1.json', await get('/articles', { per_page: 100 }));

// Every article, both formats, no max_chars (observe the server default).
for (const a of all) {
	for (const format of ['html', 'text']) {
		await save(`article/${a.id}.${format}.json`, await get(`/articles/${a.id}`, { format }));
	}
}

// Chunk walks on the longest bodies: follow offset until content_truncated is false.
const lengths = [];
for (const a of all) {
	if (a.deleted || a.parse_state !== 'parsed') continue;
	lengths.push(a);
}
const longest = lengths.sort((x, y) => (y.word_count ?? 0) - (x.word_count ?? 0)).slice(0, 3);
for (const a of longest) {
	for (const maxChars of [1000, 20000]) {
		let offset = 0;
		for (let i = 0; i < (maxChars === 1000 ? 25 : 200); i++) {
			const r = await get(`/articles/${a.id}`, { format: 'html', max_chars: maxChars, offset });
			await save(`chunks/${a.id}.max${maxChars}.off${offset}.json`, r);
			const d = r.body.data;
			if (!d?.content_truncated) break;
			offset += d.content.length;
		}
	}
}

console.log(JSON.stringify({ articles: all.length, requests, seconds: (Date.now() - t0) / 1000 }));
