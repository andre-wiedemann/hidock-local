// Stream a model file from Hugging Face into userData/models/.
//
// - Checksum-verified and atomic: see fetch-verified.ts.
// - Reports progress via callback every chunk (rate-limited to ~10 Hz to
//   avoid IPC spam on slow networks).
// - Cancellable via AbortController.
//
// Only one download per model runs at a time: calling downloadModel again
// cancels the one in flight and starts once that has cleaned up after itself,
// so the two never share the partial file.

import { mkdir } from 'node:fs/promises';
import { ModelDownloadProgress } from '../../shared/whisper.js';
import { findEntry, modelUrl, type ModelCatalogEntry } from './catalog.js';
import { fetchVerified } from './fetch-verified.js';
import { isModelDownloaded, modelPath, modelsDir } from './models.js';

type ProgressEmitter = (p: ModelDownloadProgress) => void;

interface ActiveDownload {
  controller: AbortController;
  /** Settles once the download has cleaned up. Never rejects. */
  settled: Promise<unknown>;
}

const activeDownloads = new Map<string, ActiveDownload>();

export function isDownloading(name: string): boolean {
  return activeDownloads.has(name);
}

export function cancelDownload(name: string): void {
  activeDownloads.get(name)?.controller.abort();
}

export async function downloadModel(
  name: string,
  emit: ProgressEmitter
): Promise<string> {
  const entry = findEntry(name);
  if (!entry) {
    throw new Error(`Unknown model: ${name}`);
  }

  const previous = activeDownloads.get(name);
  previous?.controller.abort();
  const controller = new AbortController();
  const run = (async () => {
    await previous?.settled;
    return isModelDownloaded(name)
      ? modelPath(name)
      : fetchModel(entry, controller.signal, emit);
  })();
  const active: ActiveDownload = { controller, settled: run.catch(() => {}) };
  activeDownloads.set(name, active);

  try {
    return await run;
  } finally {
    // A newer download may have taken over the entry.
    if (activeDownloads.get(name) === active) activeDownloads.delete(name);
  }
}

async function fetchModel(
  { name, sha256 }: ModelCatalogEntry,
  signal: AbortSignal,
  emit: ProgressEmitter
): Promise<string> {
  await mkdir(modelsDir(), { recursive: true });
  const dest = modelPath(name);

  let lastEmit = 0;
  const size = await fetchVerified({
    url: modelUrl(name),
    dest,
    sha256,
    signal,
    onProgress: (received, total) => {
      const now = Date.now();
      if (now - lastEmit < 100 && received !== total) return;
      lastEmit = now;
      emit({
        name,
        bytesDownloaded: received,
        bytesTotal: total,
        percent: total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : 0
      });
    }
  });

  // Ensure final 100% emit.
  emit({ name, bytesDownloaded: size, bytesTotal: size, percent: 100 });
  return dest;
}
