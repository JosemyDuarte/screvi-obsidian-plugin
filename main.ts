import { App, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, TFolder, normalizePath } from 'obsidian';
import { ScreviApiClient, ScreviHighlight, SyncCategory, SYNC_CATEGORIES, API_BASE_URL } from './src/api';
import { categorize, categoryFolderName, categoryLabel } from './src/categorize';
import { decodeHtmlEntities, formatObsidianTags } from './src/utils';
import { buildFrontmatter, screviSourceUrl } from './src/frontmatter';
import * as nunjucks from 'nunjucks';
import { ArticlesClient } from './src/fulltext/client';
import { parseSkipHosts } from './src/fulltext/skip';
import { FullTextSync, type FullTextReport } from './src/fulltext/sync';
import { DEFAULT_ARTICLE_TEMPLATE, normalizeTemplate } from './src/fulltext/template';
import type { ArticleFilter, FullTextState, HomeStatus } from './src/fulltext/types';
import {
	fileStateStore, obsidianConvert, obsidianDownload, obsidianTransport, obsidianVault, RemovedNotePicker,
} from './src/fulltext/obsidian';

const CACHE_FILE = 'screvi-cache.json';
const FULLTEXT_STATE_FILE = 'fulltext-state.json';
/** Per device, not in data.json: data.json travels with the vault to every device. */
export const FULLTEXT_DEVICE_KEY = 'screvi-fulltext-on-this-device';

type FilterMode = ArticleFilter['mode'];

interface FullTextSettings {
	/** Opt-in: off until the user turns it on. */
	enabled: boolean;
	filterMode: FilterMode;
	tag: string;
	homeStatus: HomeStatus;
	/** Omnivore's customQuery: extra list parameters, e.g. "tag=ai&home_status=later". */
	query: string;
	/** Sites whose articles get no note, e.g. "tldr.tech, tldrnewsletter.com". */
	skipSources: string;
	template: string;
	downloadAttachments: boolean;
}

export const DEFAULT_FULLTEXT: FullTextSettings = {
	enabled: false,
	filterMode: 'tag',
	tag: 'obsidian',
	homeStatus: 'later',
	query: '',
	skipSources: '',
	template: DEFAULT_ARTICLE_TEMPLATE,
	downloadAttachments: true,
};

type CategoryFlags = Record<SyncCategory, boolean>;

interface ScreviSyncSettings {
	apiKey: string;
	syncInterval: number;
	defaultFolder: string;
	autoSync: boolean;
	lastSyncTime: number;

	includeMetadata: boolean;
	tagPrefix: string;
	autoLinkFields: string[];
	enableAutoLinking: boolean;
	syncedCategories: CategoryFlags;
	fullText: FullTextSettings;
}

const DEFAULT_CATEGORY_FLAGS: CategoryFlags = {
	books: true,
	posts: true,
	articles: true,
	documents: true,
	youtube: true,
	personalNotes: true,
};

const DEFAULT_SETTINGS: ScreviSyncSettings = {
	apiKey: '',
	syncInterval: 2,
	defaultFolder: 'Screvi Highlights',
	autoSync: true,
	lastSyncTime: 0,
	includeMetadata: true,
	tagPrefix: "screvi",
	autoLinkFields: ["author"],
	enableAutoLinking: true,
	syncedCategories: { ...DEFAULT_CATEGORY_FLAGS },
	fullText: { ...DEFAULT_FULLTEXT },
}

const HIGHLIGHT_TEMPLATE = `{{highlight.content | blockquote}}
{%- if highlight.note %}

**Note:** {{highlight.note}}
{%- endif %}
{%- if highlight.chapter %}
**Chapter:** {{highlight.chapter}}
{%- endif %}
{%- if highlight.page %}
**Page:** {{highlight.page}}
{%- elif highlight.sourceType == 'book' and highlight.location %}
**Location:** {{highlight.location}}
{%- endif %}
{%- if highlight.tags | obsidian_tags %}
{{ highlight.tags | obsidian_tags }}
{%- endif %}

---
`;

// Every highlight carries its id marker, here as in appendHighlightsToFile, so
// a later full sync recognises what the file already holds instead of adding
// it a second time. Location is a Kindle position: only books have one worth
// showing (an article's is a character offset), and only when no page is known.
const BOOK_TEMPLATE = `{% if author %}**Author:** {{author}}
{% endif %}{% if url %}**URL:** [{{title}}]({{url}})
{% endif %}
## Highlights

{% for highlight in highlights %}
{%- if highlight.id %}<!-- screvi-id:{{highlight.id}} -->
{% endif %}{{highlight.content | blockquote}}
{%- if highlight.note %}

**Note:** {{highlight.note}}
{%- endif %}
{%- if highlight.chapter %}
**Chapter:** {{highlight.chapter}}
{%- endif %}
{%- if highlight.page %}
**Page:** {{highlight.page}}
{%- elif highlight.sourceType == 'book' and highlight.location %}
**Location:** {{highlight.location}}
{%- endif %}
{%- if highlight.tags | obsidian_tags %}
{{ highlight.tags | obsidian_tags }}
{%- endif %}

---
{% endfor %}`

export default class ScreviSyncPlugin extends Plugin {
	settings: ScreviSyncSettings;
	syncInterval: number | null = null;
	statusBarItem: HTMLElement;
	highlights: ScreviHighlight[] = [];
	apiClient: ScreviApiClient;
	nunjucksEnv: nunjucks.Environment;
	private isSyncing: boolean = false;

	async onload() {
		await this.loadSettings();

		// Initialize API client
		this.apiClient = new ScreviApiClient(this.settings.apiKey, API_BASE_URL);

		// Initialize Nunjucks template engine
		this.setupNunjucks();

		// Status bar
		this.statusBarItem = this.addStatusBarItem();
		this.updateStatusBar('Ready');

		// Commands
		this.addCommand({
			id: 'sync-highlights',
			name: 'Sync highlights',
			callback: async () => {
				await this.syncHighlights();
			}
		});

		this.addCommand({
			id: 'sync-full-text',
			name: 'Sync full-text articles',
			callback: async () => {
				await this.syncFullTextNow(false);
			}
		});

		this.addCommand({
			id: 'force-full-text-sync',
			name: 'Re-sync all full-text articles',
			callback: async () => {
				await this.syncFullTextNow(true);
			}
		});

		this.addCommand({
			id: 'restore-full-text-note',
			name: 'Bring back a deleted article note',
			callback: async () => {
				await this.pickRemovedNote();
			}
		});

		this.addCommand({
			id: 'force-full-sync',
			name: 'Force full sync',
			callback: async () => {
				await this.syncHighlights(true);
			}
		});

		// Settings tab
		this.addSettingTab(new ScreviSyncSettingTab(this.app, this));

		// Setup auto-sync
		if (this.settings.autoSync) {
			this.setupAutoSync();
		}

		// Load cached highlights
		await this.loadCachedHighlights();
	}

	onunload() {
		if (this.syncInterval !== null) {
			window.clearInterval(this.syncInterval);
			this.syncInterval = null;
		}
	}

	async loadSettings() {
		// Copy known keys explicitly so stale fields from older plugin
		// versions (e.g. a top-level 'highlights' blob) are dropped.
		const raw = (await this.loadData()) as Partial<ScreviSyncSettings> | null;
		const picked: Partial<ScreviSyncSettings> = {};
		if (raw && typeof raw === 'object') {
			if (raw.apiKey !== undefined) picked.apiKey = raw.apiKey;
			if (raw.syncInterval !== undefined) picked.syncInterval = raw.syncInterval;
			if (raw.defaultFolder !== undefined) picked.defaultFolder = raw.defaultFolder;
			if (raw.autoSync !== undefined) picked.autoSync = raw.autoSync;
			if (raw.lastSyncTime !== undefined) picked.lastSyncTime = raw.lastSyncTime;
			if (raw.includeMetadata !== undefined) picked.includeMetadata = raw.includeMetadata;
			if (raw.tagPrefix !== undefined) picked.tagPrefix = raw.tagPrefix;
			if (raw.autoLinkFields !== undefined) picked.autoLinkFields = raw.autoLinkFields;
			if (raw.enableAutoLinking !== undefined) picked.enableAutoLinking = raw.enableAutoLinking;
			if (raw.syncedCategories !== undefined) picked.syncedCategories = raw.syncedCategories;
			if (raw.fullText !== undefined) picked.fullText = raw.fullText;
		}
		this.settings = Object.assign({}, DEFAULT_SETTINGS, picked);
		// Merge any partial syncedCategories from disk with defaults so a
		// future-added category defaults to enabled rather than vanishing.
		this.settings.syncedCategories = {
			...DEFAULT_CATEGORY_FLAGS,
			...(this.settings.syncedCategories || {}),
		};
		this.settings.fullText = { ...DEFAULT_FULLTEXT, ...(this.settings.fullText || {}) };
	}

	async saveSettings() {
		await this.saveData(this.settings);
		// Update API client credentials when settings change
		if (this.apiClient) {
			this.apiClient.updateCredentials(this.settings.apiKey, API_BASE_URL);
		}
	}

	updateStatusBar(text: string) {
		this.statusBarItem.setText(`Screvi: ${text}`);
	}

	setupAutoSync() {
		if (this.syncInterval !== null) {
			window.clearInterval(this.syncInterval);
			this.syncInterval = null;
		}

		if (this.settings.autoSync && this.settings.syncInterval > 0) {
			this.syncInterval = window.setInterval(() => {
				void this.syncHighlights();
			}, this.settings.syncInterval * 60 * 60 * 1000);
			this.registerInterval(this.syncInterval);
		}
	}

	async syncHighlights(fullSync: boolean = false) {
		if (!this.settings.apiKey) {
			new Notice('Please set your API key in plugin settings');
			return;
		}

		if (this.isSyncing) {
			new Notice('Sync already in progress');
			return;
		}

		try {
			this.isSyncing = true;
			this.updateStatusBar('Syncing...');
			
			const start_from = fullSync ? undefined : this.settings.lastSyncTime;
			const highlights = await this.apiClient.fetchHighlightsSince(start_from);
			
			if (highlights.length > 0) {
				// Deduplicate new highlights before processing
				const uniqueHighlights = this.deduplicateHighlights(highlights);
				
				await this.processHighlights(await this.handOffToFullText(uniqueHighlights));
				
				// Merge with cache using id-based deduplication
				const existingIds = new Set(this.highlights.map(h => h.id).filter(Boolean));
				const newUniqueHighlights = uniqueHighlights.filter(h => !h.id || !existingIds.has(h.id));
				
				this.highlights = [...newUniqueHighlights, ...this.highlights];
				await this.saveCachedHighlights();
				
				// Use the latest server-side timestamp from fetched highlights
				const latestTimestamp = this.getLatestTimestamp(uniqueHighlights);
				if (latestTimestamp > 0) {
					this.settings.lastSyncTime = latestTimestamp;
				} else {
					// Fallback to client time only if no server timestamps available
					this.settings.lastSyncTime = Date.now();
				}
				await this.saveSettings();
				
				new Notice(`Synced ${uniqueHighlights.length} highlights from Screvi`);
				this.updateStatusBar(`Synced ${uniqueHighlights.length} highlights`);
			} else {
				new Notice('No new highlights to sync');
				this.updateStatusBar('Up to date');
			}
		} catch (error) {
			console.error('Error syncing highlights:', error);
			const errorMessage = error instanceof Error ? error.message : String(error);
			new Notice('Failed to sync highlights: ' + errorMessage);
			this.updateStatusBar('Sync failed');
		} finally {
			this.isSyncing = false;
		}

		if (this.fullTextActive()) await this.syncFullTextNow(false);
	}

	/** Whether full-text sync runs on this device: the user's choice here, else desktop only. */
	fullTextOnThisDevice(): boolean {
		const saved: unknown = this.app.loadLocalStorage(FULLTEXT_DEVICE_KEY);
		return typeof saved === 'boolean' ? saved : Platform.isDesktopApp;
	}

	setFullTextOnThisDevice(on: boolean) {
		this.app.saveLocalStorage(FULLTEXT_DEVICE_KEY, on);
	}

	fullTextActive(): boolean {
		return this.settings.fullText.enabled && this.fullTextOnThisDevice();
	}

	fullTextFilter(): ArticleFilter {
		const ft = this.settings.fullText;
		switch (ft.filterMode) {
			case 'all': return { mode: 'all' };
			case 'has_highlights': return { mode: 'has_highlights' };
			case 'home_status': return { mode: 'home_status', homeStatus: ft.homeStatus };
			case 'query': return { mode: 'query', query: ft.query };
			case 'tag': return { mode: 'tag', tag: ft.tag.trim() || DEFAULT_FULLTEXT.tag };
		}
	}

	private fullTextStore() {
		return fileStateStore(this.app, normalizePath(`${this.manifest.dir ?? ''}/${FULLTEXT_STATE_FILE}`));
	}

	/**
	 * Highlights of an article whose note the full-text sync manages are drawn
	 * inside that note's region, not appended below it. Mark those articles for
	 * a re-render instead (a highlight edit moves no field of the article list)
	 * and pass the rest on to the usual highlight notes.
	 */
	async handOffToFullText(highlights: ScreviHighlight[]): Promise<ScreviHighlight[]> {
		if (!this.fullTextActive()) return highlights;
		const store = this.fullTextStore();
		const state: FullTextState = await store.load();
		const kept: ScreviHighlight[] = [];
		let marked = false;
		for (const h of highlights) {
			const record = h.article_id ? state.articles[h.article_id] : undefined;
			// The user deleted this note: a new highlight does not bring it back.
			if (record?.status === 'removed') continue;
			if (!record || (record.status !== 'synced' && record.status !== 'edited')) {
				kept.push(h);
				continue;
			}
			record.fingerprint = '';
			marked = true;
		}
		if (marked) await store.save(state);
		return kept;
	}

	/** Let the user choose among the article notes they deleted, then sync the choice back. */
	async pickRemovedNote() {
		const { articles } = await this.fullTextStore().load();
		const removed = Object.entries(articles)
			.filter(([, r]) => r.status === 'removed')
			.map(([id, r]) => ({ id, name: r.path.split('/').pop()?.replace(/\.md$/, '') ?? id }));
		if (!removed.length) {
			new Notice('No deleted article notes to bring back.');
			return;
		}
		new RemovedNotePicker(this.app, removed, (ids) => { void this.restoreRemovedNotes(ids); }).open();
	}

	async restoreRemovedNotes(ids: string[]) {
		if (this.isSyncing) {
			new Notice('Sync already in progress');
			return;
		}
		const store = this.fullTextStore();
		const state = await store.load();
		// A record without a path is written like a new article, even from a skipped site.
		for (const id of ids) state.articles[id] = { path: '', fingerprint: '', status: 'pending' };
		await store.save(state);
		await this.syncFullTextNow(false);
	}

	async syncFullTextNow(force: boolean): Promise<FullTextReport | null> {
		if (!this.settings.apiKey) {
			new Notice('Please set your API key in plugin settings');
			return null;
		}
		if (this.isSyncing) {
			new Notice('Sync already in progress');
			return null;
		}
		this.isSyncing = true;
		const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms)) };
		try {
			this.updateStatusBar('Syncing articles…');
			const ft = this.settings.fullText;
			const sync = new FullTextSync(
				new ArticlesClient(obsidianTransport, this.settings.apiKey, clock),
				obsidianVault(this.app),
				this.fullTextStore(),
				obsidianDownload,
				{
					baseFolder: normalizePath(this.settings.defaultFolder),
					filter: this.fullTextFilter(),
					skipHosts: parseSkipHosts(ft.skipSources),
					template: ft.template,
					downloadAttachments: ft.downloadAttachments,
					force,
					today: new Date().toISOString().slice(0, 10),
					fileName: (t) => this.sanitizeFileName(t),
					render: (t, ctx) => this.renderTemplate(normalizeTemplate(t), ctx),
					convert: obsidianConvert,
				},
			);
			const r = await sync.run((done, total) => this.updateStatusBar(`Articles ${done}/${total}`));
			const parts = [
				r.created && `${r.created} new`,
				r.updated && `${r.updated} updated`,
				r.pending && `${r.pending} still being processed by Screvi`,
				r.edited && `${r.edited} left alone because you edited the synced part`,
				r.deleted && `${r.deleted} deleted in Screvi (notes kept)`,
				r.removed && `${r.removed} you deleted will stay deleted`,
			].filter(Boolean);
			new Notice(parts.length ? `Screvi articles: ${parts.join(', ')}.` : 'Screvi articles are up to date.');
			this.updateStatusBar('Articles up to date');
			return r;
		} catch (error) {
			console.error('Error syncing full-text articles:', error);
			const message = error instanceof Error ? error.message : String(error);
			new Notice(`Failed to sync articles: ${message} Progress is saved; the next sync continues from there.`);
			this.updateStatusBar('Article sync failed');
			return null;
		} finally {
			this.isSyncing = false;
		}
	}

	/**
	 * Extract the latest created_at/updated_at timestamp from a set of highlights.
	 * Returns 0 if no valid timestamps are found.
	 */
	getLatestTimestamp(highlights: ScreviHighlight[]): number {
		let latest = 0;
		for (const h of highlights) {
			const candidates = [h.updated_at, h.created_at, h.date].filter(Boolean);
			for (const candidate of candidates) {
				const ts = new Date(candidate as string).getTime();
				if (!isNaN(ts) && ts > latest) {
					latest = ts;
				}
			}
		}
		return latest;
	}

	async processHighlights(highlights: ScreviHighlight[]) {
		// Drop highlights whose category the user has disabled. Anything not
		// in the saved flags map (e.g. a future category added by a plugin
		// upgrade where settings were merged with defaults) defaults to true.
		const enabled = this.settings.syncedCategories;
		const filtered = highlights.filter(h => enabled[categorize(h)] !== false);
		if (filtered.length === 0) return;

		await this.ensureFolder(normalizePath(this.settings.defaultFolder));

		// Group by category for folder routing.
		const highlightsByCategory = this.groupHighlightsByCategory(filtered);

		for (const [category, categoryHighlights] of Object.entries(highlightsByCategory) as [SyncCategory, ScreviHighlight[]][]) {
			const folderName = categoryFolderName(category);
			const folderPath = normalizePath(`${this.settings.defaultFolder}/${this.sanitizeFileName(folderName)}`);
			await this.ensureFolder(folderPath);
			await this.createBookFiles(categoryHighlights, folderName);
		}
	}

	groupHighlightsByCategory(highlights: ScreviHighlight[]): Partial<Record<SyncCategory, ScreviHighlight[]>> {
		const groups: Partial<Record<SyncCategory, ScreviHighlight[]>> = {};
		for (const h of highlights) {
			const cat = categorize(h);
			(groups[cat] ??= []).push(h);
		}
		return groups;
	}

	async createBookFiles(highlights: ScreviHighlight[], sourceTypeDisplayName?: string) {
		const groupedHighlights = this.groupHighlightsBySource(highlights);
		const baseFolder = normalizePath(sourceTypeDisplayName
			? `${this.settings.defaultFolder}/${this.sanitizeFileName(sourceTypeDisplayName)}`
			: this.settings.defaultFolder);

		for (const [source, sourceHighlights] of Object.entries(groupedHighlights)) {
			const fileName = this.sanitizeFileName(source);
			if (!fileName) continue;
			const filePath = normalizePath(`${baseFolder}/${fileName}.md`);

			const existingFile = this.findFileCaseInsensitive(baseFolder, `${fileName}.md`);

			if (existingFile) {
				await this.appendHighlightsToFile(existingFile, sourceHighlights);
				continue;
			}

			const content = this.renderSourceNote(source, sourceHighlights);

			try {
				await this.app.vault.create(filePath, content);
			} catch (e) {
				// macOS/Windows are case-insensitive at the filesystem level,
				// but Obsidian's index uses exact-case lookups. A previous
				// sync that wrote "How to Do Great Work.md" will collide with
				// a write to "How to do great work.md", and getAbstractFile-
				// ByPath misses the existing TFile. Recover by scanning the
				// parent folder for any case-insensitive name match.
				const recovered = this.findFileCaseInsensitive(baseFolder, `${fileName}.md`);
				if (recovered) {
					await this.appendHighlightsToFile(recovered, sourceHighlights);
				} else {
					console.error('Screvi: vault.create failed for', filePath, e);
					throw e;
				}
			}
		}
	}

	/**
	 * The full text of a new note for one source: a properties block, then the
	 * header and every highlight.
	 */
	renderSourceNote(source: string, sourceHighlights: ScreviHighlight[]): string {
		const first = sourceHighlights[0];
		const author = (first?.author || '').trim();
		// The source's own link. A highlight's link is a fallback only: for a
		// Readwise import it points at Readwise Reader, not at the article.
		const url = first?.source_url || first?.url || '';

		const linkAuthor = this.settings.enableAutoLinking
			&& this.settings.autoLinkFields.includes('author')
			&& author !== '' && !author.startsWith('[[');

		const frontmatter = buildFrontmatter({
			title: source,
			author: linkAuthor ? `[[${author}]]` : author,
			type: first?.sourceType,
			source: url,
			screvi: first ? screviSourceUrl(first) : undefined,
		});

		const body = this.renderTemplate(BOOK_TEMPLATE, {
			title: source,
			author,
			url,
			highlights: sourceHighlights,
		});

		return frontmatter + body;
	}

	private findFileCaseInsensitive(folderPath: string, fileName: string): TFile | null {
		const exact = this.app.vault.getAbstractFileByPath(normalizePath(`${folderPath}/${fileName}`));
		if (exact instanceof TFile) return exact;
		const folder = this.app.vault.getAbstractFileByPath(folderPath);
		if (!(folder instanceof TFolder)) return null;
		const target = fileName.toLowerCase();
		for (const child of folder.children) {
			if (child instanceof TFile && child.name.toLowerCase() === target) {
				return child;
			}
		}
		return null;
	}

	private async appendHighlightsToFile(file: TFile, sourceHighlights: ScreviHighlight[]) {
		const existingContent = await this.app.vault.read(file);
		let newContent = existingContent;

		for (const highlight of sourceHighlights) {
			if (!this.noteHasHighlight(newContent, highlight)) {
				const rendered = this.renderTemplate(HIGHLIGHT_TEMPLATE, { highlight });
				const idMarker = highlight.id ? `<!-- screvi-id:${highlight.id} -->\n` : '';
				newContent += `\n${idMarker}${rendered}`;
			}
		}

		if (newContent !== existingContent) {
			await this.app.vault.modify(file, newContent);
		}
	}

	/**
	 * Whether a note already holds a highlight: by its id marker, or, failing
	 * that, by its quoted text. The text check matters for notes written before
	 * 1.0.6, whose first batch of highlights carries no marker: without it a
	 * full sync wrote every one of those a second time.
	 */
	noteHasHighlight(noteContent: string, highlight: ScreviHighlight): boolean {
		if (highlight.id && noteContent.includes(`<!-- screvi-id:${highlight.id} -->`)) return true;
		const quoted = this.formatAsBlockquote(decodeHtmlEntities(highlight.content || ''));
		if (!quoted) return false;
		// The whole quote, starting at the beginning of a line and ending at the
		// end of one, so a short highlight is not "found" inside a longer one.
		const at = `\n${noteContent}\n`.indexOf(`\n${quoted}\n`);
		return at !== -1;
	}

	groupHighlightsBySource(highlights: ScreviHighlight[]): Record<string, ScreviHighlight[]> {
		return highlights.reduce((groups, highlight) => {
			const source = highlight.source || 'Unknown source';
			if (!groups[source]) {
				groups[source] = [];
			}
			groups[source].push(highlight);
			return groups;
		}, {} as Record<string, ScreviHighlight[]>);
	}

	deduplicateHighlights(highlights: ScreviHighlight[]): ScreviHighlight[] {
		const seen = new Set<string>();
		return highlights.filter(highlight => {
			// Prefer id-based deduplication when available
			if (highlight.id) {
				if (seen.has(highlight.id)) {
					return false;
				}
				seen.add(highlight.id);
				return true;
			}
			// Fall back to content+date key for highlights without ids
			const key = `${highlight.content || ''}_${highlight.created_at || highlight.date || ''}`;
			if (seen.has(key)) {
				return false;
			}
			seen.add(key);
			return true;
		});
	}

	/**
	 * Ensure a folder exists, handling race conditions gracefully.
	 */
	async ensureFolder(path: string) {
		if (!this.app.vault.getAbstractFileByPath(path)) {
			try {
				await this.app.vault.createFolder(path);
			} catch (e) {
				// Folder may have been created by a concurrent operation — ignore if it now exists
				if (!this.app.vault.getAbstractFileByPath(path)) {
					throw e;
				}
			}
		}
	}

	sanitizeFileName(name: string): string {
		// Only remove characters that are actually problematic for file systems
		// Keep spaces, letters, numbers, common punctuation
		const cleaned = name
			// eslint-disable-next-line no-control-regex -- line breaks and tabs do occur in saved titles
			.replace(/[\u0000-\u001f\u007f]+/g, ' ')  // Control characters, line breaks included
			.replace(/[<>:"|?*]/g, '')      // Remove Windows forbidden characters
			.replace(/[/\\]/g, '-')        // Replace path separators with hyphens
			.trim()                         // Trim before stripping dots
			.replace(/^\.+/, '')            // A leading dot hides the note from Obsidian
			.replace(/\.+$/g, '')           // Remove trailing dots (Windows issue)
			.trim();                        // Final trim in case dots exposed whitespace

		// A file name may be 255 bytes on most disks, ".md" included. Titles
		// saved from the web run to thousands; one such note used to fail the
		// whole sync. Cut on a character boundary, never inside one.
		const MAX_BYTES = 200;
		const encoder = new TextEncoder();
		if (encoder.encode(cleaned).length <= MAX_BYTES) return cleaned;
		let kept = '';
		let bytes = 0;
		for (const char of cleaned) {
			const size = encoder.encode(char).length;
			if (bytes + size > MAX_BYTES) break;
			kept += char;
			bytes += size;
		}
		return kept.replace(/\.+$/g, '').trim();
	}

	setupNunjucks() {
		// The output is Markdown, not HTML, so nothing is HTML-escaped. With
		// escaping on, an apostrophe in a note came out as &#39; and an author
		// such as O'Brien was linked as [[O&#39;Brien]], a different note.
		this.nunjucksEnv = new nunjucks.Environment(null, { autoescape: false });
		
		// Add custom filters
		this.nunjucksEnv.addFilter('link', (str: string) => {
			if (str && str.trim()) {
				return `[[${str}]]`;
			}
			return str;
		});
		
		this.nunjucksEnv.addFilter('color', (str: string, color: string) => {
			if (str && str.trim() && color) {
				return `<mark style="background-color: ${color};">${str}</mark>`;
			}
			return str;
		});
		
		// A highlight's tags as one line of tags Obsidian reads whole.
		this.nunjucksEnv.addFilter('obsidian_tags', (tags: unknown) => formatObsidianTags(tags));

		this.nunjucksEnv.addFilter('sanitize_tag', (str: string) => {
			return this.sanitizeTagName(str);
		});
		
		this.nunjucksEnv.addFilter('date', (dateStr: string, format: string) => {
			if (dateStr) {
				const date = new Date(dateStr);
				if (!isNaN(date.getTime())) {
					return this.formatDate(date, format);
				}
			}
			return dateStr;
		});
		
		this.nunjucksEnv.addFilter('replace', (str: string, search: string, replace: string) => {
			if (str && search) {
				return str.replace(new RegExp(search, 'g'), replace || '');
			}
			return str;
		});
		
		this.nunjucksEnv.addFilter('blockquote', (str: string) => {
			if (str && str.trim()) {
				// Decode HTML entities first (in case content has &gt; etc.)
				const decoded = decodeHtmlEntities(str);
				// Split by line breaks and add > to each line
				const blockquoted = decoded.trim().split('\n').map(line => {
					// Handle empty lines by adding just ">"
					return line.trim() ? `> ${line}` : '>';
				}).join('\n');
				// Return as SafeString to prevent Nunjucks from HTML-escaping it
				return new nunjucks.runtime.SafeString(blockquoted);
			}
			return str;
		});

		this.nunjucksEnv.addFilter('decode_html', (str: string) => {
			if (str && typeof str === 'string') {
				return decodeHtmlEntities(str);
			}
			return str;
		});

		this.nunjucksEnv.addFilter('decode_text', (str: string) => {
			if (str && typeof str === 'string') {
				return decodeHtmlEntities(str);
			}
			return str;
		});
	}

	renderTemplate(template: string, data: Record<string, unknown>): string {
		try {
			// Add tag_prefix to the data context
			const contextData = {
				...data,
				tag_prefix: this.settings.tagPrefix
			};
			
			// Process auto-linking for specified fields
			if (this.settings.enableAutoLinking) {
				for (const field of this.settings.autoLinkFields) {
					const value = this.getNestedValue(contextData, field);
					if (value && typeof value === 'string' && value.trim() && 
						!value.startsWith('[[') && !value.startsWith('<mark')) {
						this.setNestedValue(contextData, field, `[[${value}]]`);
					}
				}
			}
			
			return this.nunjucksEnv.renderString(template, contextData);
		} catch (error) {
			console.error('Template rendering error:', error);
			const errorMessage = error instanceof Error ? error.message : String(error);
			return `Template Error: ${errorMessage}`;
		}
	}

	getNestedValue(obj: Record<string, unknown>, path: string): unknown {
		return path.split('.').reduce((current, key) => {
			if (current && typeof current === 'object' && key in current) {
				return (current as Record<string, unknown>)[key];
			}
			return undefined;
		}, obj as unknown);
	}

	setNestedValue(obj: Record<string, unknown>, path: string, value: unknown): void {
		const keys = path.split('.');
		const lastKey = keys.pop();
		const target = keys.reduce((current, key) => {
			if (!current[key] || typeof current[key] !== 'object') {
				current[key] = {};
			}
			return current[key] as Record<string, unknown>;
		}, obj);
		if (lastKey) {
			target[lastKey] = value;
		}
	}

	formatDate(date: Date, format: string): string {
		// Simple date formatting - supports YYYY-MM-DD format
		const year = date.getFullYear();
		const month = String(date.getMonth() + 1).padStart(2, '0');
		const day = String(date.getDate()).padStart(2, '0');
		
		return format
			.replace('YYYY', String(year))
			.replace('MM', month)
			.replace('DD', day);
	}

	formatAsBlockquote(text: string): string {
		if (!text || !text.trim()) return text;
		
		// Split by line breaks and add > to each line
		return text.trim().split('\n').map(line => {
			// Handle empty lines by adding just ">"
			return line.trim() ? `> ${line}` : '>';
		}).join('\n');
	}

	sanitizeTagName(tagName: string): string {
		// Sanitize tag names according to Obsidian requirements
		// Replace spaces with hyphens, remove special characters except underscores and hyphens
		return tagName
			.replace(/\s+/g, '-')           // Replace spaces with hyphens
			.replace(/[^\w\-/]/g, '')      // Keep only letters, numbers, underscores, hyphens, and forward slashes
			.replace(/\/+/g, '/')           // Collapse multiple slashes
			.replace(/^\/|\/$/g, '')        // Remove leading/trailing slashes
			.toLowerCase();                 // Convert to lowercase for consistency
	}

	private getCachePath(): string | null {
		if (!this.manifest.dir) return null;
		return normalizePath(`${this.manifest.dir}/${CACHE_FILE}`);
	}

	/**
	 * Load cached highlights from a dedicated cache file (separate from settings).
	 */
	async loadCachedHighlights() {
		try {
			const cachePath = this.getCachePath();
			if (cachePath && await this.app.vault.adapter.exists(cachePath)) {
				const raw = await this.app.vault.adapter.read(cachePath);
				const parsed = JSON.parse(raw) as { highlights?: ScreviHighlight[] } | null;
				this.highlights = parsed?.highlights ?? [];
			}
		} catch (error) {
			console.error('Failed to load cached highlights:', error);
			this.highlights = [];
		}
	}

	/**
	 * Save cached highlights to a dedicated cache file (separate from settings).
	 */
	async saveCachedHighlights() {
		try {
			const cachePath = this.getCachePath();
			if (!cachePath) return;
			const data = JSON.stringify({ highlights: this.highlights });
			await this.app.vault.adapter.write(cachePath, data);
		} catch (error) {
			console.error('Failed to save cached highlights:', error);
		}
	}

}

class ScreviSyncSettingTab extends PluginSettingTab {
	plugin: ScreviSyncPlugin;

	constructor(app: App, plugin: ScreviSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const {containerEl} = this;

		containerEl.empty();

		// API Key
		const apiKeySetting = new Setting(containerEl)
			.setName('API key')
			.setDesc('Your API key for authentication. ');
		
		apiKeySetting.descEl.createEl('a', {
			text: 'Get your API key',
			href: 'https://app.screvi.com/settings/api'
		});
		
		apiKeySetting.addText(text => text
			.setPlaceholder('Enter your API key')
			.setValue(this.plugin.settings.apiKey)
			.onChange(async (value) => {
				this.plugin.settings.apiKey = value;
				await this.plugin.saveSettings();
			}));

		// Destination folder. The setting has always existed; it just had no
		// control, so the only way to move the notes was hand-editing data.json.
		new Setting(containerEl)
			.setName('Folder')
			.setDesc('Where synced notes are written. Each category gets a subfolder inside it (books, articles, posts, documents, YouTube, personal notes). Changing this writes future syncs to the new folder; notes already in the old one stay put.')
			.addText(text => text
				.setPlaceholder(DEFAULT_SETTINGS.defaultFolder)
				.setValue(this.plugin.settings.defaultFolder)
				.onChange(async (value) => {
					const folder = normalizePath(value.trim() || DEFAULT_SETTINGS.defaultFolder);
					this.plugin.settings.defaultFolder = folder;
					await this.plugin.saveSettings();
				}));

		// Auto Sync
		new Setting(containerEl)
			.setName('Auto sync')
			.setDesc('Automatically sync highlights at regular intervals.')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoSync)
				.onChange(async (value) => {
					this.plugin.settings.autoSync = value;
					await this.plugin.saveSettings();
					this.plugin.setupAutoSync();
					this.display(); // Refresh settings to show/hide interval
				}));

		// Sync Interval (only show if auto sync is enabled)
		if (this.plugin.settings.autoSync) {
			new Setting(containerEl)
				.setName('Sync interval')
				.setDesc('How often to automatically sync highlights (hours).')
				.addSlider(slider => slider
					.setLimits(1, 24, 1)
					.setValue(this.plugin.settings.syncInterval)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.syncInterval = value;
						await this.plugin.saveSettings();
						this.plugin.setupAutoSync();
					}));
		}

		// What to sync
		new Setting(containerEl)
			.setName('What to sync')
			.setHeading();

		new Setting(containerEl)
			.setName('Categories')
			.setDesc('Choose which kinds of highlights to import. Disabled categories are skipped on every sync.');

		for (const category of SYNC_CATEGORIES) {
			new Setting(containerEl)
				.setName(categoryLabel(category))
				.addToggle(toggle => toggle
					.setValue(this.plugin.settings.syncedCategories[category])
					.onChange(async (value) => {
						this.plugin.settings.syncedCategories[category] = value;
						await this.plugin.saveSettings();
					}));
		}

		this.displayFullText(containerEl);

		// Sync Actions
		new Setting(containerEl)
			.setName('Actions')
			.setHeading();

		new Setting(containerEl)
			.setName('Sync now')
			.setDesc('Manually sync highlights.')
			.addButton(button => button
				.setButtonText('Sync')
				.setCta()
				.onClick(async () => {
					button.setButtonText('Syncing...');
					button.setDisabled(true);
					try {
						await this.plugin.syncHighlights();
					} catch (error) {
						console.error('Sync error:', error);
					} finally {
						button.setButtonText('Sync');
						button.setDisabled(false);
					}
				}));

		new Setting(containerEl)
			.setName('Full sync')
			.setDesc('Re-sync all highlights (ignores last sync time).')
			.addButton(button => button
				.setButtonText('Full sync')
				.onClick(async () => {
					button.setButtonText('Syncing...');
					button.setDisabled(true);
					try {
						await this.plugin.syncHighlights(true);
					} catch (error) {
						console.error('Full sync error:', error);
					} finally {
						button.setButtonText('Full sync');
						button.setDisabled(false);
					}
				}));

		// Last Sync Info
		if (this.plugin.settings.lastSyncTime > 0) {
			const lastSync = new Date(this.plugin.settings.lastSyncTime);
			containerEl.createEl('p', {
				text: `Last sync: ${lastSync.toLocaleString()}`,
				cls: 'setting-item-description'
			});
		}
	}

	private displayFullText(containerEl: HTMLElement) {
		const ft = this.plugin.settings.fullText;
		const save = async () => { await this.plugin.saveSettings(); };

		new Setting(containerEl).setName('Full-text articles').setHeading();

		new Setting(containerEl)
			.setName('Sync article text')
			.setDesc('Also write the full text of saved articles into their notes, with their highlights. Your own writing outside the synced part of a note is never changed.')
			.addToggle(t => t.setValue(ft.enabled).onChange(async (v) => {
				ft.enabled = v;
				await save();
				this.display();
			}));
		if (!ft.enabled) return;

		new Setting(containerEl)
			.setName('Run on this device')
			.setDesc('Saved for this device only. Off by default on phones and tablets: when a vault syncs between devices, one device writing article notes avoids conflicting copies.')
			.addToggle(t => t.setValue(this.plugin.fullTextOnThisDevice()).onChange((v) => {
				this.plugin.setFullTextOnThisDevice(v);
			}));

		new Setting(containerEl)
			.setName('Which articles')
			.setDesc('Saved articles that get a full-text note.')
			.addDropdown(d => d
				.addOptions({
					tag: 'With a tag',
					all: 'All saved articles',
					has_highlights: 'With highlights',
					home_status: 'In inbox, later or archive',
					query: 'Custom query',
				})
				.setValue(ft.filterMode)
				.onChange(async (v) => {
					ft.filterMode = v as FilterMode;
					await save();
					this.display();
				}));

		if (ft.filterMode === 'tag') {
			new Setting(containerEl)
				.setName('Tag')
				.setDesc('Give an article this tag to bring its text into the vault.')
				.addText(t => t.setPlaceholder(DEFAULT_FULLTEXT.tag).setValue(ft.tag).onChange(async (v) => {
					ft.tag = v.trim();
					await save();
				}));
		}
		if (ft.filterMode === 'home_status') {
			new Setting(containerEl)
				.setName('Location')
				.addDropdown(d => d
					.addOptions({ inbox: 'Inbox', later: 'Later', archive: 'Archive' })
					.setValue(ft.homeStatus)
					.onChange(async (v) => {
						ft.homeStatus = v as HomeStatus;
						await save();
					}));
		}
		if (ft.filterMode === 'query') {
			new Setting(containerEl)
				.setName('Query')
				.setDesc('Any of: tag, status, home_status, favorite, has_highlights, q, saved_since, saved_before. Example: tag=reading&home_status=later')
				.addText(t => t.setValue(ft.query).onChange(async (v) => {
					ft.query = v;
					await save();
				}));
		}

		new Setting(containerEl)
			.setName('Skip these sites')
			.setDesc('Articles from these sites get no new note. Separate sites with commas; subdomains count as different sites. Example: tldr.tech, tldrnewsletter.com')
			.addText(t => t.setValue(ft.skipSources).onChange(async (v) => {
				ft.skipSources = v;
				await save();
			}));

		new Setting(containerEl)
			.setName('Download attachments')
			.setDesc('Save article images and PDF files into the attachments folder so notes work offline. Each file is downloaded once.')
			.addToggle(t => t.setValue(ft.downloadAttachments).onChange(async (v) => {
				ft.downloadAttachments = v;
				await save();
			}));

		new Setting(containerEl)
			.setName('Article template')
			.setDesc('Nunjucks. Renders the synced part of each article note. Variables include content, highlights, title, author, tags and summary.')
			.addTextArea(t => {
				t.setValue(ft.template).onChange(async (v) => {
					ft.template = v;
					await save();
				});
				t.inputEl.rows = 12;
			})
			.addButton(b => b.setButtonText('Reset').onClick(async () => {
				ft.template = DEFAULT_ARTICLE_TEMPLATE;
				await save();
				this.display();
			}));

		new Setting(containerEl)
			.setName('Sync articles now')
			.addButton(b => b.setButtonText('Sync articles').onClick(async () => {
				b.setDisabled(true);
				try { await this.plugin.syncFullTextNow(false); } finally { b.setDisabled(false); }
			}));
	}
}
