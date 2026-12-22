import { Platform, setIcon } from 'obsidian';
import { ProtonDrivePhotosClient } from '@protontech/drive-sdk/dist/protonDrivePhotosClient';

import {
	BrowseEntry,
	getThumbnails,
	listPhotoTimeline,
	loadPhotoEntries,
	PhotoTimelineItem,
} from '../proton/browse';
import { formatProtonDriveEmbed } from '../proton/url-parser';
import { DrivePreview } from './drive-preview';

/** Tiles added to the page at a time; more are added as you scroll down. */
const TILES_PER_PAGE = 120;
/** Visible tiles are loaded together, up to the SDK's node batch size. */
const LOAD_BATCH_SIZE = 30;
/** Short pause to gather tiles scrolled into view into a single batch. */
const LOAD_BATCH_DELAY_MS = 50;

export type PhotosTimelineOptions = {
	getClient: () => Promise<ProtonDrivePhotosClient>;
	/** The element that scrolls, so pre-loading margins apply to it. */
	scrollEl: HTMLElement;
	insertMarkdown: (markdown: string) => void;
	preview: DrivePreview;
};

/**
 * The Photos tab: the photo timeline grouped by month, as a grid of
 * thumbnails. The timeline itself is only UIDs and dates, so it lists quickly;
 * details and thumbnails are loaded in batches as tiles scroll into view.
 */
export class PhotosTimeline {
	private items: PhotoTimelineItem[] = [];
	private renderedCount = 0;
	private targetCount = TILES_PER_PAGE;
	private loading = false;
	private error?: string;
	private started = false;
	private controller?: AbortController;

	private readonly tiles = new Map<string, HTMLElement>();
	private readonly thumbnailUrls = new Map<string, string>();
	private readonly pendingUids = new Set<string>();
	private batchTimer?: number;
	private loadingBatch = false;
	private lastMonth?: string;
	private currentGrid?: HTMLElement;

	private readonly statusEl: HTMLElement;
	private readonly timelineEl: HTMLElement;
	private readonly sentinelEl: HTMLElement;
	private readonly tileObserver: IntersectionObserver;
	private readonly sentinelObserver: IntersectionObserver;

	constructor(
		containerEl: HTMLElement,
		private readonly options: PhotosTimelineOptions,
	) {
		this.statusEl = containerEl.createDiv('proton-drive-browser-status');
		this.timelineEl = containerEl.createDiv('proton-photos-timeline');
		this.sentinelEl = containerEl.createDiv('proton-photos-sentinel');

		// A generous margin starts loading tiles just before they scroll in.
		this.tileObserver = new IntersectionObserver(
			(entries) => this.onTilesVisible(entries),
			{ root: options.scrollEl, rootMargin: '200px 0px' },
		);
		this.sentinelObserver = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					this.targetCount = this.renderedCount + TILES_PER_PAGE;
					this.renderTiles();
				}
			},
			{ root: options.scrollEl, rootMargin: '400px 0px' },
		);
		this.sentinelObserver.observe(this.sentinelEl);
	}

	/** Loads the timeline the first time the tab is shown. */
	show(): void {
		if (!this.started) {
			this.started = true;
			void this.load();
		}
	}

	/** Thumbnail already shown in the grid, so previews can reuse it. */
	getLoadedThumbnail(uid: string): string | undefined {
		return this.thumbnailUrls.get(uid);
	}

	/** Forgets everything; the next `show()` starts over. */
	reset(): void {
		this.controller?.abort();
		this.controller = undefined;
		if (this.batchTimer !== undefined) {
			window.clearTimeout(this.batchTimer);
			this.batchTimer = undefined;
		}
		this.tileObserver.disconnect();
		for (const url of this.thumbnailUrls.values()) {
			URL.revokeObjectURL(url);
		}
		this.thumbnailUrls.clear();
		this.tiles.clear();
		this.pendingUids.clear();
		this.items = [];
		this.renderedCount = 0;
		this.targetCount = TILES_PER_PAGE;
		this.lastMonth = undefined;
		this.currentGrid = undefined;
		this.loading = false;
		this.loadingBatch = false;
		this.error = undefined;
		this.started = false;
		this.timelineEl.empty();
		this.statusEl.empty();
	}

	destroy(): void {
		this.reset();
		this.sentinelObserver.disconnect();
	}

	private async load(): Promise<void> {
		const controller = new AbortController();
		this.controller = controller;
		this.loading = true;
		this.renderStatus();

		try {
			const client = await this.options.getClient();
			await listPhotoTimeline(
				client,
				(items) => {
					this.items.push(...items);
					this.renderTiles();
					this.renderStatus();
				},
				controller.signal,
			);
		} catch (error) {
			if (!controller.signal.aborted) {
				this.error =
					error instanceof Error ? error.message : String(error);
			}
		}
		if (controller.signal.aborted) {
			return;
		}
		this.loading = false;
		this.renderStatus();
	}

	private renderStatus(): void {
		this.statusEl.empty();
		if (this.error) {
			this.statusEl.createSpan({
				text: `Couldn't load photos: ${this.error}`,
				cls: 'proton-drive-browser-error',
			});
		} else if (this.loading) {
			this.statusEl.setText(
				this.items.length > 0
					? `Loading… ${this.items.length} photos`
					: 'Loading…',
			);
		} else if (this.items.length === 0) {
			this.statusEl.setText('No photos yet.');
		}
	}

	/** Appends tiles up to `targetCount`, adding month headers as needed. */
	private renderTiles(): void {
		const start = this.renderedCount;
		this.appendTiles();
		if (this.renderedCount > start) {
			// If the new page doesn't fill the screen, the sentinel is still in
			// view and won't fire again by itself; re-observing re-checks it.
			this.sentinelObserver.unobserve(this.sentinelEl);
			this.sentinelObserver.observe(this.sentinelEl);
		}
	}

	private appendTiles(): void {
		const end = Math.min(this.targetCount, this.items.length);
		for (; this.renderedCount < end; this.renderedCount++) {
			const item = this.items[this.renderedCount];
			if (!item) {
				break;
			}
			const month = formatMonth(item.captureTime);
			if (month !== this.lastMonth || !this.currentGrid) {
				this.lastMonth = month;
				this.timelineEl.createDiv({
					text: month,
					cls: 'proton-photos-month',
				});
				this.currentGrid =
					this.timelineEl.createDiv('proton-photos-grid');
			}
			const tile = this.currentGrid.createDiv({
				cls: 'proton-photos-tile is-loading',
				attr: { tabindex: '0', 'data-uid': item.uid },
			});
			this.tiles.set(item.uid, tile);
			this.tileObserver.observe(tile);
		}
	}

	/**
	 * Only tiles currently on (or near) screen wait to be loaded, so after a
	 * fast scroll the tiles in view load first instead of everything that
	 * flew past. Tiles stay observed until their details have loaded.
	 */
	private onTilesVisible(entries: IntersectionObserverEntry[]): void {
		for (const entry of entries) {
			const uid = (entry.target as HTMLElement).dataset.uid;
			if (!uid) {
				continue;
			}
			if (entry.isIntersecting) {
				this.pendingUids.add(uid);
			} else {
				this.pendingUids.delete(uid);
			}
		}
		this.scheduleBatch();
	}

	private scheduleBatch(): void {
		if (
			this.batchTimer !== undefined ||
			this.loadingBatch ||
			this.pendingUids.size === 0
		) {
			return;
		}
		this.batchTimer = window.setTimeout(() => {
			this.batchTimer = undefined;
			void this.loadBatch();
		}, LOAD_BATCH_DELAY_MS);
	}

	/** Loads details, then thumbnails, for the next batch of visible tiles. */
	private async loadBatch(): Promise<void> {
		const controller = this.controller;
		if (!controller) {
			return;
		}
		const uids = [...this.pendingUids].slice(0, LOAD_BATCH_SIZE);
		uids.forEach((uid) => this.pendingUids.delete(uid));
		this.loadingBatch = true;

		try {
			const client = await this.options.getClient();
			const entries = await loadPhotoEntries(
				client,
				uids,
				controller.signal,
			);
			if (controller.signal.aborted) {
				return;
			}
			for (const uid of uids) {
				const tile = this.tiles.get(uid);
				if (tile) {
					this.tileObserver.unobserve(tile);
				}
			}
			for (const entry of entries) {
				const tile = this.tiles.get(entry.uid);
				if (tile) {
					this.setUpTile(tile, entry);
				}
			}
			await getThumbnails(
				client,
				uids,
				(uid, data) => {
					const tile = this.tiles.get(uid);
					if (!tile || controller.signal.aborted) {
						return;
					}
					const url = URL.createObjectURL(
						new Blob([data], { type: 'image/jpeg' }),
					);
					this.thumbnailUrls.set(uid, url);
					tile.createEl('img', { attr: { src: url, alt: '' } });
				},
				controller.signal,
			);
		} catch (error) {
			if (!controller.signal.aborted) {
				console.warn('Proton Drive: failed to load photos', error);
				// Re-observing reports the tiles' visibility again, so the
				// ones still on screen are retried.
				for (const uid of uids) {
					const tile = this.tiles.get(uid);
					if (tile) {
						this.tileObserver.unobserve(tile);
						this.tileObserver.observe(tile);
					}
				}
			}
		} finally {
			if (!controller.signal.aborted) {
				for (const uid of uids) {
					this.tiles.get(uid)?.removeClass('is-loading');
				}
				this.loadingBatch = false;
				this.scheduleBatch();
			}
		}
	}

	private setUpTile(tile: HTMLElement, entry: BrowseEntry): void {
		tile.setAttr('aria-label', entry.name);
		// Shown until the thumbnail covers it, or for good if there is none.
		setIcon(
			tile.createSpan('proton-photos-placeholder'),
			entry.kind === 'video' ? 'film' : 'image',
		);
		if (entry.kind === 'video') {
			setIcon(tile.createSpan('proton-photos-badge'), 'play');
		}
		if (entry.kind !== 'image' && entry.kind !== 'video') {
			tile.addClass('is-disabled');
			return;
		}

		const markdown = formatProtonDriveEmbed(entry.uid);
		const insert = () => this.options.insertMarkdown(markdown);
		tile.addEventListener('click', insert);
		tile.addEventListener('keydown', (event) => {
			if (event.key === 'Enter') {
				event.preventDefault();
				insert();
			}
		});
		// On touch screens a long-press opens the preview instead.
		tile.draggable = !Platform.isMobile;
		tile.addEventListener('dragstart', (event) => {
			event.dataTransfer?.setData('text/plain', markdown);
			if (event.dataTransfer) {
				event.dataTransfer.effectAllowed = 'copy';
			}
		});
		this.options.preview.attach(tile, entry);
	}
}

function formatMonth(date: Date): string {
	const sameYear = date.getFullYear() === new Date().getFullYear();
	return date.toLocaleDateString(undefined, {
		month: 'long',
		...(sameYear ? {} : { year: 'numeric' }),
	});
}
