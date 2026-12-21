import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rename, unlink } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface FetchVerifiedOptions {
  url: string;
  dest: string;
  /** Expected SHA-256 of the file, lowercase hex. */
  sha256: string;
  signal?: AbortSignal;
  /** `total` is 0 if the server doesn't send a Content-Length. */
  onProgress?: (received: number, total: number) => void;
}

export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash, { signal });
  return hash.digest('hex');
}

/**
 * Download `url` to `dest` and return its size. Writes to `<dest>.partial`
 * and renames only once the checksum matches, so `dest` never holds an
 * incomplete, corrupted or cancelled download. Callers must not run two
 * downloads to the same `dest` at once.
 */
export async function fetchVerified(opts: FetchVerifiedOptions): Promise<number> {
  const { url, dest, sha256, signal, onProgress } = opts;
  const partial = `${dest}.partial`;
  // Drop any prior partial file — we don't currently support resumption.
  await unlink(partial).catch(() => {});

  try {
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status} fetching ${url}`);
    }
    const total = parseInt(response.headers.get('content-length') ?? '0', 10);

    let received = 0;
    // Progress is counted inside the pipeline. A 'data' listener on the
    // source alongside pipeline() made Node write some neighbouring blocks
    // in swapped order: right size, wrong content.
    await pipeline(
      Readable.fromWeb(
        response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>
      ),
      async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          received += chunk.length;
          onProgress?.(received, total);
          yield chunk;
        }
      },
      createWriteStream(partial),
      { signal }
    );

    // Hash what is on disk, not what passed through: the write is what broke.
    const actual = await sha256File(partial, signal);
    if (actual !== sha256) {
      throw new Error(`Checksum mismatch for ${url}: got ${actual}, expected ${sha256}`);
    }
    signal?.throwIfAborted();
    await rename(partial, dest);
    return received;
  } catch (err) {
    await unlink(partial).catch(() => {});
    throw err;
  }
}
