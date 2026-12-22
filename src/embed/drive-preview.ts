import {
	BrowseEntry,
	downloadFile,
	FileClient,
	getThumbnail,
} from '../proton/browse';

/** How long the pointer must rest on a row before the preview opens. */
const HOVER_DELAY_MS = 350;
/** How long a touch must be held to count as a long-press. */
const LONG_PRESS_MS = 450;
/** A touch that moves further than this is a scroll, not a long-press. */
const LONG_PRESS_SLOP_PX = 10;
/** Thumbnails kept in memory; the oldest are released beyond this. */
const MAX_CACHED_THUMBNAILS = 200;
const POPOVER_GAP_PX = 8;
/** Images without a thumbnail are downloaded whole, up to this size. */
const MAX_FULL_IMAGE_BYTES = 25 * 1024 * 1024;
/** Full images are shrunk to this many pixels on their long side. */
const PREVIEW_MAX_DIMENSION = 512;

/**
 * Thumbnail previews for browser rows: shown after hovering a row on desktop,
 * or while long-pressing it on touch screens. Thumbnails are downloaded on
 * demand, one file at a time, and cached as blob URLs for the session.
 */
export class DrivePreview {
	/** Blob URL per node, or `undefined` when the file has no thumbnail. */
	private readonly cache = new Map<string, Promise<string | undefined>>();
	private popoverEl?: HTMLElement;
	private currentUid?: string;
	private timer?: number;
	/** Set after a long-press so the tap that ends it doesn't insert the file. */
	private suppressClick = false;

	constructor(
		/** My files and Photos live on different volumes with their own client. */
		private readonly getClient: (entry: BrowseEntry) => Promise<FileClient>,
		private readonly formatMeta: (entry: BrowseEntry) => string,
		/**
		 * A thumbnail already loaded elsewhere (the photo grid). It stays owned
		 * by its loader, so it's used as is and never cached or revoked here.
		 */
		private readonly findLoadedThumbnail: (
			uid: string,
		) => string | undefined = () => undefined,
	) {}

	/** Wires hover and long-press handling onto a file row. */
	attach(row: HTMLElement, entry: BrowseEntry): void {
		row.addEventListener('pointerenter', (event) => {
			if (event.pointerType === 'mouse') {
				this.schedule(
					() => this.show(row, entry, false),
					HOVER_DELAY_MS,
				);
			}
		});
		row.addEventListener('pointerleave', (event) => {
			if (event.pointerType === 'mouse') {
				this.hide();
			}
		});

		let startX = 0;
		let startY = 0;
		row.addEventListener('pointerdown', (event) => {
			this.suppressClick = false;
			if (event.pointerType === 'mouse') {
				// Clicking inserts the file; get the preview out of the way.
				this.hide();
				return;
			}
			startX = event.clientX;
			startY = event.clientY;
			this.schedule(() => {
				this.suppressClick = true;
				this.show(row, entry, true);
			}, LONG_PRESS_MS);
		});
		row.addEventListener('pointermove', (event) => {
			if (
				event.pointerType !== 'mouse' &&
				!this.popoverEl &&
				Math.hypot(event.clientX - startX, event.clientY - startY) >
					LONG_PRESS_SLOP_PX
			) {
				this.cancelTimer();
			}
		});
		const endTouch = (event: PointerEvent) => {
			if (event.pointerType !== 'mouse') {
				this.hide();
			}
		};
		row.addEventListener('pointerup', endTouch);
		row.addEventListener('pointercancel', endTouch);

		// Capture phase, so this runs before the row's own click handler.
		row.addEventListener(
			'click',
			(event) => {
				if (this.suppressClick) {
					this.suppressClick = false;
					event.preventDefault();
					event.stopImmediatePropagation();
				}
			},
			{ capture: true },
		);
		// Long-pressing would otherwise open the system context menu.
		row.addEventListener('contextmenu', (event) => {
			if (this.suppressClick || this.popoverEl) {
				event.preventDefault();
			}
		});
		row.addEventListener('dragstart', () => this.hide());
	}

	hide(): void {
		this.cancelTimer();
		this.popoverEl?.remove();
		this.popoverEl = undefined;
		this.currentUid = undefined;
	}

	/** Hides the preview and releases every cached thumbnail. */
	clear(): void {
		this.hide();
		for (const url of this.cache.values()) {
			void url.then((value) => value && URL.revokeObjectURL(value));
		}
		this.cache.clear();
	}

	private schedule(callback: () => void, delay: number): void {
		this.cancelTimer();
		this.timer = window.setTimeout(() => {
			this.timer = undefined;
			callback();
		}, delay);
	}

	private cancelTimer(): void {
		if (this.timer !== undefined) {
			window.clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	private show(row: HTMLElement, entry: BrowseEntry, touch: boolean): void {
		this.hide();
		this.currentUid = entry.uid;

		const popover = row.doc.body.createDiv('proton-drive-preview');
		this.popoverEl = popover;
		const media = popover.createDiv('proton-drive-preview-media');
		media.createSpan({
			text: 'Loading preview…',
			cls: 'proton-drive-preview-placeholder',
		});
		popover.createDiv({
			text: entry.name,
			cls: 'proton-drive-preview-name',
		});
		const meta = this.formatMeta(entry);
		if (meta) {
			popover.createDiv({
				text: meta,
				cls: 'proton-drive-preview-meta',
			});
		}

		const place = () => this.position(popover, row, touch);
		place();

		const showNoPreview = () => {
			media.empty();
			media.createSpan({
				text: 'No preview available',
				cls: 'proton-drive-preview-placeholder',
			});
			place();
		};

		void this.getPreviewUrl(entry).then((url) => {
			if (this.currentUid !== entry.uid || this.popoverEl !== popover) {
				return;
			}
			if (!url) {
				showNoPreview();
				return;
			}
			const img = createEl('img', { attr: { src: url, alt: '' } });
			img.addEventListener('load', () => {
				media.empty();
				media.appendChild(img);
				place();
			});
			img.addEventListener('error', () => {
				console.warn(
					'Proton Drive: thumbnail could not be decoded',
					entry.uid,
				);
				showNoPreview();
			});
		});
	}

	private getPreviewUrl(entry: BrowseEntry): Promise<string | undefined> {
		const uid = entry.uid;
		const loaded = this.findLoadedThumbnail(uid);
		if (loaded) {
			return Promise.resolve(loaded);
		}
		const cached = this.cache.get(uid);
		if (cached) {
			// Re-insert so the most recently used entries are evicted last.
			this.cache.delete(uid);
			this.cache.set(uid, cached);
			return cached;
		}

		const request = this.loadPreview(entry)
			.then((blob) => (blob ? URL.createObjectURL(blob) : undefined))
			.catch((error) => {
				console.warn('Proton Drive: thumbnail request failed', error);
				return undefined;
			});
		this.cache.set(uid, request);

		if (this.cache.size > MAX_CACHED_THUMBNAILS) {
			const [oldestUid, oldest] = this.cache.entries().next().value ?? [];
			if (oldestUid !== undefined && oldest) {
				this.cache.delete(oldestUid);
				void oldest.then(
					(value) => value && URL.revokeObjectURL(value),
				);
			}
		}
		return request;
	}

	/**
	 * The file's thumbnail if it has one. Otherwise, for images that aren't
	 * too large, the whole file shrunk down: hovering is an explicit request
	 * to see the file, and many upload tools don't create thumbnails.
	 */
	private async loadPreview(entry: BrowseEntry): Promise<Blob | undefined> {
		const client = await this.getClient(entry);
		const thumbnail = await getThumbnail(client, entry.uid);
		if (thumbnail) {
			return new Blob([thumbnail], { type: 'image/jpeg' });
		}
		if (
			entry.kind !== 'image' ||
			entry.size === undefined ||
			entry.size > MAX_FULL_IMAGE_BYTES
		) {
			return undefined;
		}
		const full = await downloadFile(client, entry, MAX_FULL_IMAGE_BYTES);
		return (await shrinkImage(full)) ?? full;
	}

	/**
	 * Desktop: beside the row, preferring the left since the panel usually
	 * sits in the right sidebar. Touch: centred above the row (below if there's
	 * no room), so the finger doesn't cover it.
	 */
	private position(
		popover: HTMLElement,
		row: HTMLElement,
		touch: boolean,
	): void {
		const win = row.win;
		const rowRect = row.getBoundingClientRect();
		const { width, height } = popover.getBoundingClientRect();
		const maxLeft = win.innerWidth - width - POPOVER_GAP_PX;
		const maxTop = win.innerHeight - height - POPOVER_GAP_PX;
		const clamp = (value: number, max: number) =>
			Math.max(POPOVER_GAP_PX, Math.min(value, max));

		let left: number;
		let top: number;
		if (touch) {
			left = (win.innerWidth - width) / 2;
			top =
				rowRect.top - height - POPOVER_GAP_PX >= POPOVER_GAP_PX
					? rowRect.top - height - POPOVER_GAP_PX
					: rowRect.bottom + POPOVER_GAP_PX;
		} else {
			const leftSide = rowRect.left - width - POPOVER_GAP_PX;
			const rightSide = rowRect.right + POPOVER_GAP_PX;
			if (leftSide >= POPOVER_GAP_PX) {
				left = leftSide;
				top = rowRect.top;
			} else if (rightSide <= maxLeft) {
				left = rightSide;
				top = rowRect.top;
			} else {
				left = rowRect.left;
				top = rowRect.bottom + POPOVER_GAP_PX;
			}
		}
		popover.setCssStyles({
			left: `${clamp(left, maxLeft)}px`,
			top: `${clamp(top, maxTop)}px`,
		});
	}
}

/**
 * Scales an image down so cached previews don't hold full-size photos in
 * memory. Returns `undefined` if the browser can't decode it this way (SVG,
 * for example), in which case the original is shown as is.
 */
async function shrinkImage(blob: Blob): Promise<Blob | undefined> {
	let bitmap: ImageBitmap;
	try {
		bitmap = await createImageBitmap(blob);
	} catch {
		return undefined;
	}
	try {
		const scale = Math.min(
			1,
			PREVIEW_MAX_DIMENSION / Math.max(bitmap.width, bitmap.height),
		);
		if (scale === 1) {
			return blob;
		}
		const canvas = createEl('canvas');
		canvas.width = Math.round(bitmap.width * scale);
		canvas.height = Math.round(bitmap.height * scale);
		canvas
			.getContext('2d')
			?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		// WebP keeps transparency; browsers without it fall back to PNG.
		return await new Promise<Blob | undefined>((resolve) =>
			canvas.toBlob(
				(result) => resolve(result ?? undefined),
				'image/webp',
				0.85,
			),
		);
	} finally {
		bitmap.close();
	}
}
