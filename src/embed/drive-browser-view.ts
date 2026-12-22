import {
	IconName,
	ItemView,
	Platform,
	setIcon,
	ViewStateResult,
	WorkspaceLeaf,
} from 'obsidian';

import {
	BrowseEntry,
	BrowseFolder,
	compareEntries,
	getMyFilesRoot,
	listFolder,
} from '../proton/browse';
import { DriveService } from '../proton/drive-service';
import { formatProtonDriveEmbed } from '../proton/url-parser';
import { DrivePreview } from './drive-preview';
import { PhotosTimeline } from './photos-timeline';

export const VIEW_TYPE_PROTON_DRIVE_BROWSER = 'proton-drive-browser';

export type DriveBrowserActions = {
	signIn: () => void;
	insertMarkdown: (markdown: string) => void;
	pasteNodeUid: () => void;
};

type BrowserTab = 'files' | 'photos';

const KIND_ICONS: Record<BrowseEntry['kind'], IconName> = {
	folder: 'folder',
	image: 'image',
	video: 'film',
	document: 'file-text',
	unsupported: 'file',
};

export class DriveBrowserView extends ItemView {
	/** Breadcrumb trail; the last element is the folder being shown. */
	private path: BrowseFolder[] = [];
	/** Completed listings, so navigating back is instant. Cleared by refresh. */
	private readonly listingCache = new Map<string, BrowseEntry[]>();
	private entries: BrowseEntry[] = [];
	private filter = '';
	private loading = false;
	private error?: string;
	private loadController?: AbortController;
	private renderScheduled = false;
	/** Row elements for the current folder, reused across renders. */
	private readonly rowEls = new Map<string, HTMLElement>();
	private readonly preview: DrivePreview;
	private photos?: PhotosTimeline;
	private tab: BrowserTab = 'files';

	private tabsEl!: HTMLElement;
	private tabButtons!: Record<BrowserTab, HTMLElement>;
	private filesPane!: HTMLElement;
	private photosPane!: HTMLElement;
	private navEl!: HTMLElement;
	private statusEl!: HTMLElement;
	private listEl!: HTMLElement;
	private filterInput!: HTMLInputElement;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly driveService: DriveService,
		private readonly actions: DriveBrowserActions,
	) {
		super(leaf);
		this.preview = new DrivePreview(
			(entry) => this.driveService.getClientForNodeUid(entry.uid),
			formatMeta,
			(uid) => this.photos?.getLoadedThumbnail(uid),
		);
	}

	getViewType(): string {
		return VIEW_TYPE_PROTON_DRIVE_BROWSER;
	}

	getDisplayText(): string {
		return 'Proton drive';
	}

	getIcon(): IconName {
		return 'cloud';
	}

	/** Remembers the open tab across restarts. */
	getState(): Record<string, unknown> {
		return { tab: this.tab };
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		const tab = (state as { tab?: unknown } | null)?.tab;
		if (tab === 'files' || tab === 'photos') {
			this.tab = tab;
			if (this.tabsEl) {
				this.showTab(tab);
			}
		}
		await super.setState(state, result);
	}

	onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass('proton-drive-browser');

		this.tabsEl = this.contentEl.createDiv('proton-drive-browser-tabs');
		const makeTab = (tab: BrowserTab, label: string) => {
			const button = this.tabsEl.createEl('button', { text: label });
			button.addEventListener('click', () => {
				this.showTab(tab);
				this.app.workspace.requestSaveLayout();
			});
			return button;
		};
		this.tabButtons = {
			files: makeTab('files', 'My files'),
			photos: makeTab('photos', 'Photos'),
		};

		this.filesPane = this.contentEl.createDiv('proton-drive-browser-pane');
		this.photosPane = this.contentEl.createDiv('proton-drive-browser-pane');
		this.photos = new PhotosTimeline(this.photosPane, {
			getClient: () => this.driveService.getPhotosClient(),
			scrollEl: this.contentEl,
			insertMarkdown: (markdown) => this.actions.insertMarkdown(markdown),
			preview: this.preview,
		});

		this.navEl = this.filesPane.createDiv('proton-drive-browser-nav');
		this.filterInput = this.filesPane.createEl('input', {
			type: 'search',
			cls: 'proton-drive-browser-filter',
			placeholder: 'Filter this folder',
		});
		this.filterInput.addEventListener('input', () => {
			this.filter = this.filterInput.value.trim().toLowerCase();
			this.renderList();
			this.renderStatus();
		});
		this.statusEl = this.filesPane.createDiv('proton-drive-browser-status');
		this.listEl = this.filesPane.createDiv('proton-drive-browser-list');
		// The whole view scrolls, not the list.
		this.registerDomEvent(this.contentEl, 'scroll', () =>
			this.preview.hide(),
		);

		const footer = this.contentEl.createDiv('proton-drive-browser-footer');
		footer
			.createEl('a', { text: 'Paste a node UID instead', href: '#' })
			.addEventListener('click', (event) => {
				event.preventDefault();
				this.actions.pasteNodeUid();
			});

		this.register(
			this.driveService.onAuthChange(() => {
				this.reset();
				void this.start();
			}),
		);

		// Not awaited: the panel should appear immediately and fill in as the
		// listing loads, instead of blocking Obsidian's view setup.
		void this.start();
		return Promise.resolve();
	}

	onClose(): Promise<void> {
		this.loadController?.abort();
		this.photos?.destroy();
		this.preview.clear();
		return Promise.resolve();
	}

	private reset(): void {
		this.loadController?.abort();
		this.path = [];
		this.listingCache.clear();
		this.entries = [];
		this.error = undefined;
		this.loading = false;
		this.clearRows();
		this.photos?.reset();
		this.preview.clear();
	}

	private showTab(tab: BrowserTab): void {
		this.tab = tab;
		if (!this.driveService.isLoggedIn()) {
			// The sign-in prompt lives in the My files pane; just remember the
			// tab for when the user signs in.
			return;
		}
		this.preview.hide();
		this.filesPane.toggle(tab === 'files');
		this.photosPane.toggle(tab === 'photos');
		for (const [name, button] of Object.entries(this.tabButtons)) {
			button.toggleClass('is-active', name === tab);
		}
		if (tab === 'photos') {
			this.photos?.show();
		}
	}

	private clearRows(): void {
		this.preview.hide();
		this.rowEls.clear();
		this.listEl.empty();
	}

	private async start(): Promise<void> {
		if (!this.driveService.isLoggedIn()) {
			this.renderSignedOut();
			return;
		}

		this.tabsEl.show();
		this.showTab(this.tab);
		this.filterInput.show();
		try {
			const client = await this.driveService.getClient();
			const root = await getMyFilesRoot(client);
			await this.openFolder([root]);
		} catch (error) {
			this.error = errorMessage(error);
			this.renderNav();
			this.render();
		}
	}

	private async openFolder(
		path: BrowseFolder[],
		refresh = false,
	): Promise<void> {
		const folder = path[path.length - 1];
		if (!folder) {
			return;
		}

		this.loadController?.abort();
		const changedFolder =
			this.path[this.path.length - 1]?.uid !== folder.uid || refresh;
		this.path = path;
		this.filter = '';
		this.filterInput.value = '';
		this.error = undefined;
		if (changedFolder) {
			this.clearRows();
		}
		this.renderNav();

		if (refresh) {
			this.listingCache.delete(folder.uid);
		}
		const cached = this.listingCache.get(folder.uid);
		if (cached) {
			this.entries = cached;
			this.loading = false;
			this.render();
			return;
		}

		const controller = new AbortController();
		this.loadController = controller;
		this.entries = [];
		this.loading = true;
		this.render();

		try {
			const client = await this.driveService.getClient();
			await listFolder(
				client,
				folder.uid,
				(batch) => {
					this.entries = this.entries.concat(batch);
					this.scheduleRender();
				},
				controller.signal,
			);
			if (controller.signal.aborted) {
				return;
			}
			this.listingCache.set(folder.uid, this.entries);
		} catch (error) {
			if (controller.signal.aborted) {
				return;
			}
			this.error = errorMessage(error);
		}

		this.loading = false;
		this.render();
	}

	/** Coalesce batch arrivals into at most one re-render per frame. */
	private scheduleRender(): void {
		if (this.renderScheduled) {
			return;
		}
		this.renderScheduled = true;
		this.contentEl.win.requestAnimationFrame(() => {
			this.renderScheduled = false;
			this.render();
		});
	}

	/** Status and list only; the nav bar is rebuilt only when the folder changes. */
	private render(): void {
		this.renderStatus();
		this.renderList();
	}

	private renderSignedOut(): void {
		// Signing in happens from the My files pane; hide the tabs until then.
		this.tabsEl.hide();
		this.filesPane.show();
		this.photosPane.hide();
		this.navEl.empty();
		this.filterInput.hide();
		this.clearRows();
		this.statusEl.empty();
		this.statusEl.createEl('p', {
			text: 'Sign in to proton drive to browse your files.',
		});
		this.statusEl
			.createEl('button', { text: 'Sign in', cls: 'mod-cta' })
			.addEventListener('click', () => this.actions.signIn());
	}

	private renderNav(): void {
		this.navEl.empty();

		const up = this.navEl.createDiv({
			cls: 'clickable-icon',
			attr: { 'aria-label': 'Up one folder' },
		});
		setIcon(up, 'arrow-up');
		if (this.path.length > 1) {
			up.addEventListener('click', () => {
				void this.openFolder(this.path.slice(0, -1));
			});
		} else {
			up.addClass('is-disabled');
		}

		const crumbs = this.navEl.createDiv('proton-drive-browser-crumbs');
		this.path.forEach((folder, index) => {
			if (index > 0) {
				crumbs.createSpan({
					text: '›',
					cls: 'proton-drive-browser-sep',
				});
			}
			const isCurrent = index === this.path.length - 1;
			const crumb = crumbs.createSpan({
				text: folder.name,
				cls: isCurrent
					? 'proton-drive-browser-crumb is-current'
					: 'proton-drive-browser-crumb',
			});
			if (!isCurrent) {
				crumb.addEventListener('click', () => {
					void this.openFolder(this.path.slice(0, index + 1));
				});
			}
		});

		const refresh = this.navEl.createDiv({
			cls: 'clickable-icon',
			attr: { 'aria-label': 'Refresh' },
		});
		setIcon(refresh, 'refresh-cw');
		refresh.addEventListener('click', () => {
			if (this.path.length === 0) {
				// The root itself failed to load; retry from scratch.
				this.reset();
				void this.start();
				return;
			}
			void this.openFolder(this.path, true);
		});
	}

	private renderStatus(): void {
		this.statusEl.empty();
		if (this.error) {
			this.statusEl.createSpan({
				text: `Couldn't load this folder: ${this.error}`,
				cls: 'proton-drive-browser-error',
			});
		} else if (this.loading) {
			this.statusEl.setText(
				this.entries.length > 0
					? `Loading… ${this.entries.length} items`
					: 'Loading…',
			);
		} else if (this.entries.length === 0) {
			this.statusEl.setText('This folder is empty.');
		}
	}

	/**
	 * Updates the list in place while batches arrive. Existing rows are reused
	 * and only moved when their position changes, so clicks and keyboard focus
	 * aren't lost to re-renders during loading.
	 */
	private renderList(): void {
		const sorted = [...this.entries].sort(compareEntries);

		let cursor = this.listEl.firstChild;
		for (const entry of sorted) {
			let row = this.rowEls.get(entry.uid);
			if (!row) {
				row = this.createRow(entry);
				this.rowEls.set(entry.uid, row);
			}
			row.toggle(
				!this.filter || entry.name.toLowerCase().includes(this.filter),
			);
			if (row === cursor) {
				cursor = cursor.nextSibling;
			} else {
				this.listEl.insertBefore(row, cursor);
			}
		}
	}

	private createRow(entry: BrowseEntry): HTMLElement {
		const row = createDiv({
			cls: 'proton-drive-browser-row',
			attr: { tabindex: '0' },
		});
		setIcon(
			row.createSpan('proton-drive-browser-icon'),
			KIND_ICONS[entry.kind],
		);
		row.createSpan({ text: entry.name, cls: 'proton-drive-browser-name' });

		const meta = formatMeta(entry);
		if (meta) {
			row.createSpan({ text: meta, cls: 'proton-drive-browser-meta' });
		}

		let activate: (() => void) | undefined;
		if (entry.kind === 'folder') {
			row.addClass('is-folder');
			activate = () => {
				void this.openFolder([
					...this.path,
					{ uid: entry.uid, name: entry.name },
				]);
			};
		} else if (entry.kind === 'unsupported') {
			row.addClass('is-disabled');
			row.setAttr('aria-label', "This file type can't be embedded");
		} else {
			const markdown = formatProtonDriveEmbed(entry.uid);
			activate = () => this.actions.insertMarkdown(markdown);
			row.setAttr('aria-label', 'Click to insert, or drag into a note');
			// On touch screens a long-press opens the preview instead.
			row.draggable = !Platform.isMobile;
			row.addEventListener('dragstart', (event) => {
				event.dataTransfer?.setData('text/plain', markdown);
				if (event.dataTransfer) {
					event.dataTransfer.effectAllowed = 'copy';
				}
			});
		}

		if (entry.kind !== 'folder') {
			this.preview.attach(row, entry);
		}

		if (activate) {
			const run = activate;
			row.addEventListener('click', run);
			row.addEventListener('keydown', (event) => {
				if (event.key === 'Enter') {
					event.preventDefault();
					run();
				}
			});
		}
		return row;
	}
}

function formatMeta(entry: BrowseEntry): string {
	const parts: string[] = [];
	if (entry.size !== undefined) {
		parts.push(formatBytes(entry.size));
	}
	if (entry.modified) {
		parts.push(formatDate(entry.modified));
	}
	return parts.join(' · ');
}

function formatBytes(bytes: number): string {
	if (bytes >= 1024 ** 3) {
		return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
	}
	if (bytes >= 1024 ** 2) {
		return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
	}
	if (bytes >= 1024) {
		return `${Math.round(bytes / 1024)} KB`;
	}
	return `${bytes} B`;
}

function formatDate(date: Date): string {
	const sameYear = date.getFullYear() === new Date().getFullYear();
	return date.toLocaleDateString(undefined, {
		month: 'short',
		day: 'numeric',
		...(sameYear ? {} : { year: 'numeric' }),
	});
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
