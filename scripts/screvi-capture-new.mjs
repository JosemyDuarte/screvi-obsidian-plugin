// Save URLs to Screvi (POST /articles, needs a write-scoped key), then capture
// each article right away (queued) and again once parsing settles. Not part
// of the plugin build.
//
//   SCREVI_API_KEY=sk_... node scripts/screvi-capture-new.mjs <url>... [--out .screvi-raw]
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const BASE = 'https://api.screvi.com/api/v1';
const KEY = process.env.SCREVI_API_KEY;
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const OUT = outIdx >= 0 ? args.splice(outIdx, 2)[1] : '.screvi-raw';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, params = {}, body) {
	await sleep(700);
	const url = new URL(BASE + path);
	for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
	const t0 = performance.now();
	const res = await fetch(url, {
		method,
		headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json' },
		body: body ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	let json; try { json = JSON.parse(text); } catch { json = text; }
	return { request: { method, path, params, body }, status: res.status, ms: Math.round(performance.now() - t0), headers: Object.fromEntries(res.headers), body: json };
}
async function save(name, value) {
	const file = join(OUT, name);
	await mkdir(join(file, '..'), { recursive: true });
	await writeFile(file, JSON.stringify(value, null, '\t') + '\n');
}

const saved = [];
for (const url of args) {
	const r = await call('POST', '/articles', {}, { url });
	const id = r.body?.data?.id ?? r.body?.id;
	await save(`new/${id ?? 'failed'}.post.json`, r);
	console.log(url, r.status, id, JSON.stringify(r.body).slice(0, 300));
	if (id) saved.push(id);
}
for (const id of saved) {
	for (const format of ['html', 'text']) await save(`new/${id}.queued.${format}.json`, await call('GET', `/articles/${id}`, { format }));
}
// Poll until every article leaves queued/fetching, up to 5 minutes.
const pending = new Set(saved);
const t0 = Date.now();
while (pending.size && Date.now() - t0 < 300_000) {
	await sleep(10_000);
	for (const id of [...pending]) {
		const r = await call('GET', `/articles/${id}`, { format: 'text', max_chars: 1000 });
		const state = r.body?.data?.parse_state;
		console.log(id, state, Math.round((Date.now() - t0) / 1000) + 's');
		if (state !== 'queued' && state !== 'fetching') pending.delete(id);
	}
}
for (const id of saved) {
	for (const format of ['html', 'text']) await save(`article/${id}.${format}.json`, await call('GET', `/articles/${id}`, { format }));
}
console.log(JSON.stringify({ saved, stillPending: [...pending] }));
