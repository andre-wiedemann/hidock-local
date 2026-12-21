// Stream a model file from Hugging Face into userData/models/.
//
// - Checksum-verified and atomic: see fetch-verified.ts.
// - Reports progress via callback every chunk (rate-limited to ~10 Hz to
//   avoid IPC spam on slow networks).
// - Cancellable via AbortController.
//
// Concurrent downloads of the same model are guarded by an in-memory map
// of active AbortControllers; calling downloadModel a second time while
// one is in flight cancels the first.

import { mkdir } from 'node:fs/promises';
import { ModelDownloadProgress } from '../../shared/whisper.js';
import { findEntry, modelUrl } from './catalog.js';
import { fetchVerified } from './fetch-verified.js';
import { isModelDownloaded, modelPath, modelsDir } from './models.js';

type ProgressEmitter = (p: ModelDownloadProgress) => void;

const activeDownloads = new Map<string, AbortController>();

export function isDownloading(name: string): boolean {
  return activeDownloads.has(name);
}

export function cancelDownload(name: string): void {
  activeDownloads.get(name)?.abort();
}

export async function downloadModel(
  name: string,
  emit: ProgressEmitter
): Promise<string> {
  const entry = findEntry(name);
  if (!entry) {
    throw new Error(`Unknown model: ${name}`);
  }
  if (isModelDownloaded(name)) {
    return modelPath(name);
  }
  // Cancel any prior in-flight download of the same model.
  activeDownloads.get(name)?.abort();
  const controller = new AbortController();
  activeDownloads.set(name, controller);

  await mkdir(modelsDir(), { recursive: true });
  const dest = modelPath(name);

  try {
    let lastEmit = 0;
    const size = await fetchVerified({
      url: modelUrl(name),
      dest,
      sha256: entry.sha256,
      signal: controller.signal,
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
  } finally {
    activeDownloads.delete(name);
  }
}
