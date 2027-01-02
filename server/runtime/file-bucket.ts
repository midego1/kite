import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { assertPlainObjectKey } from "../../src/lib/storage/object-key-utils";
import { entrySortKey, listLimit, listStart, mayHoldKeys } from "./file-bucket-utils";
import { HalfWrittenFiles } from "./half-written-files";
import { UnfinishedUploads } from "./unfinished-uploads";

/**
 * The R2 bucket API over a directory. Objects are files under `root`; the
 * HTTP and custom metadata R2 would keep ride in a `.meta.json` sidecar.
 * Covers what the app uses: get (with a byte range), put (streamed to disk), delete, head,
 * list and multipart uploads (adapted from Mailflare 9f66e13).
 */
type StoredMeta = {
	httpMetadata?: { contentType?: string; contentDisposition?: string; cacheControl?: string };
	customMetadata?: Record<string, string>;
	size: number;
	uploaded: string;
	etag: string;
	/** Of the bytes as they were written; not for an upload in parts, as on R2. */
	md5?: string;
};

function assertInside(root: string, path: string) {
	const full = resolve(path);
	if (full !== root && !full.startsWith(root + sep)) throw new Error("Object key escapes the bucket root");
	return full;
}

class FileObject {
	constructor(
		readonly key: string,
		private readonly path: string,
		private readonly meta: StoredMeta,
		private readonly range?: { offset: number; length: number },
	) {}

	get size() {
		return this.meta.size;
	}
	get etag() {
		return this.meta.etag;
	}
	get httpEtag() {
		return `"${this.meta.etag}"`;
	}
	get uploaded() {
		return new Date(this.meta.uploaded);
	}
	get httpMetadata() {
		return this.meta.httpMetadata ?? {};
	}
	get customMetadata() {
		return this.meta.customMetadata ?? {};
	}
	get version() {
		return this.meta.etag;
	}
	get checksums() {
		const { md5 } = this.meta;
		return {
			...(md5 ? { md5: Uint8Array.from(Buffer.from(md5, "hex")).buffer } : {}),
			toJSON: () => (md5 ? { md5 } : {}),
		};
	}
	get body(): ReadableStream<Uint8Array> {
		if (this.range?.length === 0) return new ReadableStream({ start: (controller) => controller.close() });
		const options = this.range
			? { start: this.range.offset, end: this.range.offset + this.range.length - 1 }
			: undefined;
		return Readable.toWeb(createReadStream(this.path, options)) as ReadableStream<Uint8Array>;
	}
	get bodyUsed() {
		return false;
	}
	/** A ranged object reads only its range, so a slice of a 25 MiB raw message never loads the whole file. */
	async arrayBuffer(): Promise<ArrayBuffer> {
		if (!this.range) {
			const buffer = await readFile(this.path);
			return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
		}
		const bytes = new Uint8Array(Math.max(0, this.range.length));
		const file = await open(this.path, "r");
		try {
			let read = 0;
			while (read < bytes.length) {
				const { bytesRead } = await file.read(bytes, read, bytes.length - read, this.range.offset + read);
				if (bytesRead === 0) break;
				read += bytesRead;
			}
			return bytes.buffer.slice(0, read);
		} finally {
			await file.close();
		}
	}
	async text(): Promise<string> {
		return Buffer.from(await this.arrayBuffer()).toString("utf8");
	}
	async json<T>(): Promise<T> {
		return JSON.parse(await this.text()) as T;
	}
	async blob(): Promise<Blob> {
		return new Blob([await this.arrayBuffer()], { type: this.meta.httpMetadata?.contentType });
	}
	writeHttpMetadata(headers: Headers) {
		if (this.meta.httpMetadata?.contentType) headers.set("Content-Type", this.meta.httpMetadata.contentType);
		if (this.meta.httpMetadata?.contentDisposition)
			headers.set("Content-Disposition", this.meta.httpMetadata.contentDisposition);
		if (this.meta.httpMetadata?.cacheControl) headers.set("Cache-Control", this.meta.httpMetadata.cacheControl);
	}
}

export class FileBucket {
	private readonly root: string;
	/** Read by `clearUnfinishedUploads`. */
	readonly unfinished: UnfinishedUploads;
	/** Read by `findHalfWrittenFiles` and `clearHalfWrittenFiles`. */
	readonly halfWritten: HalfWrittenFiles;

	constructor(root: string, elapsed?: () => number) {
		this.root = resolve(root);
		this.unfinished = new UnfinishedUploads(join(this.root, MULTIPART_DIRECTORY), elapsed);
		this.halfWritten = new HalfWrittenFiles(this.root, MULTIPART_DIRECTORY, elapsed);
	}

	private pathFor(key: string) {
		// `join` resolves `.` and `..`, which would let a key built from input reach another key under the root.
		assertPlainObjectKey(key);
		return assertInside(this.root, join(this.root, key));
	}

	private async readMeta(key: string): Promise<StoredMeta | null> {
		try {
			return JSON.parse(await readFile(`${this.pathFor(key)}.meta.json`, "utf8")) as StoredMeta;
		} catch {
			try {
				const info = await stat(this.pathFor(key));
				return { size: info.size, uploaded: info.mtime.toISOString(), etag: String(info.mtimeMs) };
			} catch {
				return null;
			}
		}
	}

	async get(key: string, options?: { range?: { offset?: number; length?: number; suffix?: number } }) {
		const meta = await this.readMeta(key);
		if (!meta) return null;
		let range: { offset: number; length: number } | undefined;
		if (options?.range) {
			const offset =
				options.range.suffix != null ? Math.max(meta.size - options.range.suffix, 0) : (options.range.offset ?? 0);
			const length = Math.min(options.range.length ?? meta.size - offset, meta.size - offset);
			range = { offset, length };
		}
		return new FileObject(key, this.pathFor(key), meta, range);
	}

	async head(key: string) {
		const meta = await this.readMeta(key);
		return meta ? new FileObject(key, this.pathFor(key), meta) : null;
	}

	/**
	 * Streams are piped to disk, so a large object is never held in memory; the file appears only once complete.
	 * Like R2, `onlyIf` makes the write conditional on the current etag and a refused write returns null; the check
	 * and the swap run under a per-object lock, so two writers in this process cannot both pass it.
	 */
	async put(key: string, value: BucketValue | null, options?: PutOptions) {
		const path = this.pathFor(key);
		await mkdir(dirname(path), { recursive: true });
		const temporary = this.halfWritten.begin(path);
		try {
			const hash = createHash("md5");
			const hashed = async function* (source: AsyncIterable<Uint8Array>) {
				for await (const chunk of source) {
					hash.update(chunk);
					yield chunk;
				}
			};
			await pipeline(toReadable(value), hashed, createWriteStream(temporary));
			const httpMetadata =
				options?.httpMetadata instanceof Headers
					? { contentType: options.httpMetadata.get("content-type") ?? undefined }
					: options?.httpMetadata;
			return await withObjectLock(path, async () => {
				if (!conditionHolds(options?.onlyIf, (await this.readMeta(key))?.etag ?? null)) {
					await rm(temporary, { force: true });
					return null;
				}
				await rename(temporary, path);
				const { size } = await stat(path);
				const md5 = hash.digest("hex");
				return this.writeMeta(key, path, { httpMetadata, customMetadata: options?.customMetadata, size, md5 });
			});
		} catch (error) {
			await rm(temporary, { force: true });
			throw error;
		} finally {
			this.halfWritten.end(temporary);
		}
	}

	private async writeMeta(key: string, path: string, meta: Omit<StoredMeta, "uploaded" | "etag">) {
		const stored: StoredMeta = {
			...meta,
			uploaded: new Date().toISOString(),
			// Random, so two writes in the same millisecond never share a version a conditional write could confuse.
			etag: randomUUID().replaceAll("-", ""),
		};
		await writeFile(`${path}.meta.json`, JSON.stringify(stored));
		return new FileObject(key, path, stored);
	}

	async delete(keys: string | string[]) {
		for (const key of Array.isArray(keys) ? keys : [keys]) {
			const path = this.pathFor(key);
			await rm(path, { force: true });
			await rm(`${path}.meta.json`, { force: true });
		}
	}

	/**
	 * Keys in lexical order, as R2 lists them; `cursor` is the last key of the previous page, `startAfter` any key.
	 * The walk visits directories in key order and skips subtrees outside the prefix or before the start key, so a
	 * page reads only the directories on its way and stops after `limit` keys, however many objects the bucket holds.
	 */
	async list(options?: { prefix?: string; cursor?: string; startAfter?: string; limit?: number }) {
		const prefix = options?.prefix ?? "";
		const limit = listLimit(options?.limit);
		const after = listStart(options?.cursor, options?.startAfter);
		// One key past the page tells whether it is truncated.
		const keys: string[] = [];
		await this.collectKeys(this.root, "", prefix, after, limit + 1, keys);
		const page = keys.slice(0, limit);
		const objects = [];
		for (const key of page) {
			const meta = await this.readMeta(key);
			if (meta) objects.push(new FileObject(key, this.pathFor(key), meta));
		}
		const truncated = keys.length > limit;
		return { objects, truncated, cursor: truncated ? page.at(-1) : undefined, delimitedPrefixes: [] as string[] };
	}

	/** Appends keys under `directory` (whose keys start with `keyPrefix`) in order until `keys` holds `max`. */
	private async collectKeys(
		directory: string,
		keyPrefix: string,
		prefix: string,
		after: string,
		max: number,
		keys: string[],
	): Promise<void> {
		let entries;
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch (error) {
			// Only a folder that is not there is empty: an unreadable one must not pass for one without files.
			if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
			throw error;
		}
		const candidates = [];
		for (const entry of entries) {
			const isDirectory = entry.isDirectory();
			if (isDirectory ? directory === this.root && entry.name === MULTIPART_DIRECTORY : isSidecar(entry.name)) continue;
			const path = keyPrefix + entrySortKey(entry.name, isDirectory);
			if (mayHoldKeys(path, isDirectory, prefix, after)) candidates.push({ name: entry.name, isDirectory, path });
		}
		candidates.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		for (const entry of candidates) {
			if (keys.length >= max) return;
			if (entry.isDirectory) await this.collectKeys(join(directory, entry.name), entry.path, prefix, after, max, keys);
			else keys.push(entry.path);
		}
	}

	private multipartDirectory(uploadId: string) {
		if (!/^[\w-]+$/.test(uploadId)) throw new Error("Invalid multipart upload id");
		return join(this.root, MULTIPART_DIRECTORY, uploadId);
	}

	async createMultipartUpload(key: string, options?: { httpMetadata?: StoredMeta["httpMetadata"] }) {
		this.pathFor(key);
		const uploadId = randomUUID();
		this.unfinished.use(uploadId);
		const directory = this.multipartDirectory(uploadId);
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "upload.json"), JSON.stringify({ key, httpMetadata: options?.httpMetadata ?? {} }));
		return this.resumeMultipartUpload(key, uploadId);
	}

	/** Parts are files in a per-upload directory; completing concatenates them in part order into the object. */
	resumeMultipartUpload(key: string, uploadId: string) {
		const directory = this.multipartDirectory(uploadId);
		const partPath = (partNumber: number) => join(directory, `part-${partNumber}`);
		const readUpload = async () => {
			const upload = JSON.parse(await readFile(join(directory, "upload.json"), "utf8")) as UploadMeta;
			if (upload.key !== key) throw new Error("The multipart upload belongs to another key");
			return upload;
		};
		return {
			key,
			uploadId,
			uploadPart: async (partNumber: number, value: BucketValue) => {
				if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS)
					throw new Error("Invalid part number");
				this.unfinished.use(uploadId);
				await readUpload();
				const temporary = `${partPath(partNumber)}.${randomUUID()}.partial`;
				try {
					await pipeline(toReadable(value), createWriteStream(temporary));
					await rename(temporary, partPath(partNumber));
				} catch (error) {
					await rm(temporary, { force: true });
					throw error;
				}
				this.unfinished.use(uploadId);
				const { size } = await stat(partPath(partNumber));
				return { partNumber, etag: partEtag(partNumber, size) };
			},
			abort: async () => {
				await rm(directory, { recursive: true, force: true });
				this.unfinished.end(uploadId);
			},
			complete: async (parts: { partNumber: number; etag: string }[]) => {
				this.unfinished.use(uploadId);
				const upload = await readUpload();
				const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
				if (!ordered.length) throw new Error("A multipart upload needs at least one part");
				for (const part of ordered) {
					const info = await stat(partPath(part.partNumber)).catch(() => null);
					if (!info || part.etag !== partEtag(part.partNumber, info.size))
						throw new Error(`Invalid part ${part.partNumber}`);
				}
				const path = this.pathFor(key);
				await mkdir(dirname(path), { recursive: true });
				const temporary = this.halfWritten.begin(path);
				const out = createWriteStream(temporary);
				try {
					for (const part of ordered) await pipeline(createReadStream(partPath(part.partNumber)), out, { end: false });
					out.end();
					await finished(out);
					await rename(temporary, path);
				} catch (error) {
					out.destroy();
					await rm(temporary, { force: true });
					throw error;
				} finally {
					this.halfWritten.end(temporary);
				}
				const { size } = await stat(path);
				const object = await this.writeMeta(key, path, { httpMetadata: upload.httpMetadata, size });
				await rm(directory, { recursive: true, force: true });
				this.unfinished.end(uploadId);
				return object;
			},
		};
	}
}

type BucketValue = ArrayBuffer | ArrayBufferView | string | ReadableStream | Blob;
type PutConditional = { etagMatches?: string; etagDoesNotMatch?: string };
type PutOptions = {
	httpMetadata?: StoredMeta["httpMetadata"] | Headers;
	customMetadata?: Record<string, string>;
	onlyIf?: PutConditional;
};

/** Whether a conditional write may go ahead against the object's etag (null when absent); "*" matches any object. */
function conditionHolds(onlyIf: PutConditional | undefined, etag: string | null): boolean {
	if (!onlyIf) return true;
	const matches = (wanted: string) => etag !== null && (wanted === "*" || wanted === etag);
	if (onlyIf.etagMatches !== undefined && !matches(onlyIf.etagMatches)) return false;
	return onlyIf.etagDoesNotMatch === undefined || !matches(onlyIf.etagDoesNotMatch);
}

/** The tail of each object's queue of writes in this process, so a check and the write after it are atomic. */
const objectLocks = new Map<string, Promise<unknown>>();

async function withObjectLock<T>(path: string, run: () => Promise<T>): Promise<T> {
	const previous = objectLocks.get(path) ?? Promise.resolve();
	const current = previous.catch(() => undefined).then(run);
	objectLocks.set(path, current);
	try {
		return await current;
	} finally {
		if (objectLocks.get(path) === current) objectLocks.delete(path);
	}
}
type UploadMeta = { key: string; httpMetadata?: StoredMeta["httpMetadata"] };

const MULTIPART_DIRECTORY = ".multipart";

function isSidecar(name: string) {
	return name.endsWith(".meta.json") || name.endsWith(".partial");
}
const MAX_PARTS = 10_000;

function partEtag(partNumber: number, size: number): string {
	return `${partNumber}-${size.toString(16)}`;
}

function toReadable(value: BucketValue | null): Readable {
	if (value === null) return Readable.from([]);
	if (typeof value === "string") return Readable.from([Buffer.from(value)]);
	if (value instanceof ArrayBuffer) return Readable.from([Buffer.from(value)]);
	if (ArrayBuffer.isView(value)) return Readable.from([Buffer.from(value.buffer, value.byteOffset, value.byteLength)]);
	if (value instanceof Blob) return Readable.fromWeb(value.stream() as never);
	return Readable.fromWeb(value as never);
}

export function openFileBucket(root: string): R2Bucket {
	return new FileBucket(root) as unknown as R2Bucket;
}
