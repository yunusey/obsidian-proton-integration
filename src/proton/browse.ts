import {
	NodeEntity,
	NodeType,
	ProtonDriveClient,
	ThumbnailType,
} from '@protontech/drive-sdk';
import { ProtonDrivePhotosClient } from '@protontech/drive-sdk/dist/protonDrivePhotosClient';

import { downloadFileToArrayBuffer } from './embed/download';
import {
	classifyEmbedMedia,
	EmbedMediaKind,
	getNodeDisplayName,
	mimeTypeForEmbed,
} from './embed/media';

/**
 * Everything that talks to the SDK's listing APIs lives here, so SDK API
 * changes only need to be handled in this file.
 */

export type BrowseEntry = {
	uid: string;
	name: string;
	kind: 'folder' | EmbedMediaKind;
	mediaType?: string;
	size?: number;
	modified?: Date;
};

export type BrowseFolder = {
	uid: string;
	name: string;
};

export type PhotoTimelineItem = {
	uid: string;
	captureTime: Date;
};

/** Either client can download thumbnails and files for its own nodes. */
export type FileClient = Pick<
	ProtonDriveClient | ProtonDrivePhotosClient,
	'iterateThumbnails' | 'getFileDownloader'
>;

/** Matches the SDK's internal node batch size, so each chunk is one request. */
const CHUNK_SIZE = 30;
/** Node chunks loaded in parallel while the UID listing keeps paging. */
const MAX_CHUNKS_IN_FLIGHT = 4;
/** Timeline items handed to the UI at once while the timeline streams in. */
const TIMELINE_BATCH_SIZE = 200;

export async function getMyFilesRoot(
	client: ProtonDriveClient,
): Promise<BrowseFolder> {
	const root = await client.getMyFilesRootFolder();
	return { uid: root.uid, name: 'My files' };
}

/**
 * Lists a folder's children, calling `onEntries` as soon as each chunk is
 * decrypted. Chunks are loaded while the UID listing is still paging, so the
 * first rows show up without waiting for the whole folder.
 *
 * Output is unsorted; callers sort with `compareEntries`.
 */
export async function listFolder(
	client: ProtonDriveClient,
	folderUid: string,
	onEntries: (entries: BrowseEntry[]) => void,
	signal: AbortSignal,
): Promise<void> {
	const inFlight = new Set<Promise<void>>();
	// Chunk tasks never reject; the first failure is kept and rethrown at the
	// end, so parallel chunks can't produce unhandled rejections.
	let firstError: Error | undefined;

	const loadChunk = async (uids: string[]): Promise<void> => {
		try {
			const entries: BrowseEntry[] = [];
			for await (const node of client.iterateNodes(uids, signal)) {
				if ('missingUid' in node || node.trashTime) {
					continue;
				}
				entries.push(toBrowseEntry(node));
			}
			if (!signal.aborted && entries.length > 0) {
				onEntries(entries);
			}
		} catch (error) {
			firstError ??=
				error instanceof Error
					? error
					: new Error('Failed to load folder contents');
		}
	};

	const startChunk = async (uids: string[]): Promise<void> => {
		while (inFlight.size >= MAX_CHUNKS_IN_FLIGHT) {
			await Promise.race(inFlight);
		}
		if (signal.aborted) {
			return;
		}
		const task = loadChunk(uids).finally(() => inFlight.delete(task));
		inFlight.add(task);
	};

	let chunk: string[] = [];
	for await (const uid of client.iterateFolderChildrenNodeUids(
		folderUid,
		undefined,
		signal,
	)) {
		if (firstError || signal.aborted) {
			break;
		}
		chunk.push(uid);
		if (chunk.length === CHUNK_SIZE) {
			await startChunk(chunk);
			chunk = [];
		}
	}
	if (chunk.length > 0 && !firstError && !signal.aborted) {
		await startChunk(chunk);
	}
	await Promise.all(inFlight);
	if (firstError) {
		throw firstError;
	}
}

/**
 * The SDK's thumbnail downloader keeps per-client buffers shared by every
 * `iterateThumbnails` call, so overlapping calls can receive each other's
 * results. Requests are queued so only one runs at a time.
 */
let thumbnailQueue: Promise<unknown> = Promise.resolve();

/**
 * Downloads the small (Type1) thumbnail of a file, if it has one. Thumbnails
 * are made by the uploading app, so many files (especially non-images) have
 * none; that and any download error both return `undefined`.
 */
export function getThumbnail(
	client: FileClient,
	nodeUid: string,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
	const request = thumbnailQueue.then(async () => {
		try {
			for await (const result of client.iterateThumbnails(
				[nodeUid],
				ThumbnailType.Type1,
			)) {
				if (result.nodeUid === nodeUid && result.ok) {
					return result.thumbnail;
				}
			}
		} catch (error) {
			console.warn('Proton Drive: thumbnail download failed', error);
		}
		return undefined;
	});
	thumbnailQueue = request;
	return request;
}

/** Downloads a whole file, for previewing images that have no thumbnail. */
export async function downloadFile(
	client: FileClient,
	entry: BrowseEntry,
	maxBytes: number,
): Promise<Blob> {
	const downloader = await client.getFileDownloader(entry.uid);
	const data = await downloadFileToArrayBuffer(downloader, maxBytes);
	const type =
		entry.kind === 'folder'
			? undefined
			: mimeTypeForEmbed(entry.kind, entry.mediaType, entry.name);
	return new Blob([data], { type: type ?? 'application/octet-stream' });
}

/**
 * Downloads the thumbnails of several files, calling `onThumbnail` for each
 * one as it arrives. Files without a thumbnail are skipped. Shares the queue
 * with `getThumbnail`.
 */
export function getThumbnails(
	client: FileClient,
	nodeUids: string[],
	onThumbnail: (nodeUid: string, data: Uint8Array<ArrayBuffer>) => void,
	signal?: AbortSignal,
): Promise<void> {
	const wanted = new Set(nodeUids);
	const request = thumbnailQueue.then(async () => {
		if (signal?.aborted) {
			return;
		}
		try {
			for await (const result of client.iterateThumbnails(
				nodeUids,
				ThumbnailType.Type1,
				signal,
			)) {
				if (result.ok && wanted.delete(result.nodeUid)) {
					onThumbnail(result.nodeUid, result.thumbnail);
				}
			}
		} catch (error) {
			if (!signal?.aborted) {
				console.warn('Proton Drive: thumbnail download failed', error);
			}
		}
	});
	thumbnailQueue = request;
	return request;
}

/**
 * Streams the photo timeline, newest first, in batches. Only UIDs and capture
 * times are listed; details are loaded per batch with `loadPhotoEntries` as
 * photos come into view.
 */
export async function listPhotoTimeline(
	client: ProtonDrivePhotosClient,
	onItems: (items: PhotoTimelineItem[]) => void,
	signal: AbortSignal,
): Promise<void> {
	let batch: PhotoTimelineItem[] = [];
	for await (const item of client.iterateTimeline(signal)) {
		if (signal.aborted) {
			return;
		}
		batch.push({ uid: item.nodeUid, captureTime: item.captureTime });
		if (batch.length >= TIMELINE_BATCH_SIZE) {
			onItems(batch);
			batch = [];
		}
	}
	if (batch.length > 0 && !signal.aborted) {
		onItems(batch);
	}
}

export async function loadPhotoEntries(
	client: ProtonDrivePhotosClient,
	nodeUids: string[],
	signal: AbortSignal,
): Promise<BrowseEntry[]> {
	const entries: BrowseEntry[] = [];
	for await (const node of client.iterateNodes(nodeUids, signal)) {
		if ('missingUid' in node || node.trashTime) {
			continue;
		}
		const entry = toBrowseEntry(node);
		if (node.photo?.captureTime) {
			entry.modified = node.photo.captureTime;
		}
		entries.push(entry);
	}
	return entries;
}

function toBrowseEntry(node: NodeEntity): BrowseEntry {
	const name = getNodeDisplayName(node.name);
	if (node.type === NodeType.Folder || node.type === NodeType.Album) {
		return { uid: node.uid, name, kind: 'folder' };
	}
	return {
		uid: node.uid,
		name,
		kind: classifyEmbedMedia(node.mediaType, name, node.type),
		mediaType: node.mediaType,
		size: node.activeRevision?.claimedSize ?? node.totalStorageSize,
		modified:
			node.activeRevision?.claimedModificationTime ??
			node.modificationTime,
	};
}

const collator = new Intl.Collator(undefined, {
	numeric: true,
	sensitivity: 'base',
});

/** Folders first, then natural name order ("file 2" before "file 10"). */
export function compareEntries(a: BrowseEntry, b: BrowseEntry): number {
	const aFolder = a.kind === 'folder';
	const bFolder = b.kind === 'folder';
	if (aFolder !== bFolder) {
		return aFolder ? -1 : 1;
	}
	return collator.compare(a.name, b.name);
}
