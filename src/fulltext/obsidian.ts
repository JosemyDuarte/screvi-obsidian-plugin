import { App, FuzzySuggestModal, TFile, TFolder, htmlToMarkdown, normalizePath, requestUrl } from 'obsidian';
import type { Transport } from './client';
import type { ConvertDeps } from './convert';
import type { Download, StateStore, VaultPort } from './sync';
import { emptyState, type FullTextState } from './types';

// Adapters from the sync's ports to Obsidian. Nothing here decides anything.

const lower = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

export const obsidianTransport: Transport = async ({ url, headers }) => {
	const res = await requestUrl({ url, headers, throw: false });
	let json: unknown = null;
	try { json = res.json; } catch { /* not JSON: the status explains it */ }
	return { status: res.status, headers: lower(res.headers ?? {}), json };
};

/** Attachments come from other hosts, so no API key is sent. */
export const obsidianDownload: Download = async (url) => {
	const res = await requestUrl({ url, throw: false });
	return { status: res.status, headers: lower(res.headers ?? {}), arrayBuffer: res.arrayBuffer };
};

export const obsidianConvert: ConvertDeps = {
	parseHtml: (html) => new DOMParser().parseFromString(html, 'text/html'),
	toMarkdown: (root) => htmlToMarkdown(root),
};

function file(app: App, path: string): TFile {
	const f = app.vault.getAbstractFileByPath(normalizePath(path));
	if (!(f instanceof TFile)) throw new Error(`Screvi: ${path} is not a file.`);
	return f;
}

/** Exists, ignoring case: a macOS or Windows disk refuses a second file that differs only by case. */
function existsAnyCase(app: App, path: string): boolean {
	const p = normalizePath(path);
	if (app.vault.getAbstractFileByPath(p)) return true;
	const slash = p.lastIndexOf('/');
	const folder = app.vault.getAbstractFileByPath(slash < 0 ? '/' : p.slice(0, slash));
	if (!(folder instanceof TFolder)) return false;
	const name = p.slice(slash + 1).toLowerCase();
	return folder.children.some((c) => c.name.toLowerCase() === name);
}

export function obsidianVault(app: App): VaultPort {
	return {
		markdownFiles: (folder) => {
			const prefix = normalizePath(folder) + '/';
			return app.vault.getMarkdownFiles().filter((f) => f.path.startsWith(prefix)).map((f) => f.path);
		},
		read: (path) => app.vault.read(file(app, path)),
		exists: (path) => existsAnyCase(app, path),
		create: async (path, content) => { await app.vault.create(normalizePath(path), content); },
		modify: (path, content) => app.vault.modify(file(app, path), content),
		createBinary: async (path, data) => { await app.vault.createBinary(normalizePath(path), data); },
		ensureFolder: async (path) => {
			const parts = normalizePath(path).split('/');
			for (let i = 1; i <= parts.length; i++) {
				const p = parts.slice(0, i).join('/');
				if (app.vault.getAbstractFileByPath(p)) continue;
				try { await app.vault.createFolder(p); } catch (e) {
					if (!app.vault.getAbstractFileByPath(p)) throw e;
				}
			}
		},
	};
}

/** The state file sits next to data.json, outside the notes. */
export function fileStateStore(app: App, path: string): StateStore {
	return {
		load: async () => {
			try {
				// A save that stopped between remove and rename left only the .tmp.
				const from = (await app.vault.adapter.exists(path)) ? path
					: (await app.vault.adapter.exists(`${path}.tmp`)) ? `${path}.tmp` : null;
				if (!from) return emptyState();
				const parsed = JSON.parse(await app.vault.adapter.read(from)) as FullTextState;
				return parsed?.version === 1 ? parsed : emptyState();
			} catch {
				return emptyState();
			}
		},
		save: async (state) => {
			const tmp = `${path}.tmp`;
			await app.vault.adapter.write(tmp, JSON.stringify(state));
			if (await app.vault.adapter.exists(path)) await app.vault.adapter.remove(path);
			await app.vault.adapter.rename(tmp, path);
		},
	};
}

export interface RemovedNote {
	id: string;
	name: string;
}

/** Choose one deleted article note, or all of them. */
export class RemovedNotePicker extends FuzzySuggestModal<RemovedNote[]> {
	constructor(app: App, private removed: RemovedNote[], private onChoose: (ids: string[]) => void) {
		super(app);
		this.setPlaceholder('Which deleted note should come back?');
	}
	getItems(): RemovedNote[][] {
		const each = this.removed.map((n) => [n]);
		return this.removed.length > 1 ? [...each, this.removed] : each;
	}
	getItemText(notes: RemovedNote[]): string {
		return notes.length === 1 ? notes[0].name : `All ${notes.length} deleted notes`;
	}
	onChooseItem(notes: RemovedNote[]) {
		this.onChoose(notes.map((n) => n.id));
	}
}
