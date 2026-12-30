import ScreviSyncPlugin from '../../main';
import { ArticlesClient, TokenBucket } from '../../src/fulltext/client';
import { FullTextSync, type FullTextOptions, type VaultPort } from '../../src/fulltext/sync';
import { DEFAULT_ARTICLE_TEMPLATE, normalizeTemplate } from '../../src/fulltext/template';
import type { ArticleFilter } from '../../src/fulltext/types';
import { FakeScrevi, fakeClock, memoryPort, memoryState, testConvert } from './fakeScrevi';
import { MemoryVault } from './memoryVault';

export const BASE = 'Screvi Highlights';

/** The plugin's real template engine and filename rules, without Obsidian. */
export function pluginHelpers(): ScreviSyncPlugin {
	const stub = Object.create(ScreviSyncPlugin.prototype) as ScreviSyncPlugin;
	stub.settings = {
		...(stub.settings ?? {}),
		tagPrefix: 'screvi',
		autoLinkFields: ['author'],
		enableAutoLinking: true,
	} as ScreviSyncPlugin['settings'];
	stub.setupNunjucks();
	return stub;
}

export interface Harness {
	vault: MemoryVault;
	port: VaultPort;
	server: FakeScrevi;
	store: ReturnType<typeof memoryState>;
	run(overrides?: Partial<FullTextOptions>, port?: VaultPort, maxChars?: number): ReturnType<FullTextSync['run']>;
	/** Every file in the vault, text and binary, as one comparable object. */
	snapshot(): Record<string, string>;
}

export function harness(filter: ArticleFilter = { mode: 'all' }, server = new FakeScrevi(), vault = new MemoryVault()): Harness {
	const plugin = pluginHelpers();
	const store = memoryState();
	const port = memoryPort(vault);
	return {
		vault, port, server, store,
		snapshot: () => {
			const out: Record<string, string> = {};
			for (const [k, v] of vault.files) out[k] = v;
			for (const [k, v] of vault.binaries) out[k] = `<binary ${v.byteLength}>`;
			return out;
		},
		run: (overrides = {}, p = port, maxChars?: number) => {
			const clock = fakeClock();
			const client = new ArticlesClient(server.transport, 'sk_test', clock, new TokenBucket(clock), maxChars);
			const opts: FullTextOptions = {
				baseFolder: BASE,
				filter,
				skipHosts: new Set(),
				template: DEFAULT_ARTICLE_TEMPLATE,
				downloadAttachments: true,
				force: false,
				today: '2026-12-08',
				fileName: (t) => plugin.sanitizeFileName(t),
				render: (t, ctx) => plugin.renderTemplate(normalizeTemplate(t), ctx),
				convert: testConvert,
				...overrides,
			};
			// Yield a macrotask after the run: happy-dom frees a closed window only then,
			// and a sync over fake I/O otherwise never leaves the microtask queue.
			const settle = () => new Promise<void>((r) => setTimeout(r, 0));
			return new FullTextSync(client, p, store, server.download, opts).run()
				.then(async (report) => { await settle(); return report; }, async (e: unknown) => { await settle(); throw e; });
		},
	};
}
