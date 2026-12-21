import { HIDOCK_P1_IN_ENDPOINT, HIDOCK_P1_OUT_ENDPOINT } from '../../../shared/types.js';
import {
  CMD_GET_BATTERY_STATUS,
  CMD_GET_RECORDING_QUALITY,
  CMD_GET_SETTINGS,
  CMD_QUERY_DEVICE_INFO,
  CMD_QUERY_DEVICE_TIME,
  CMD_QUERY_FILE_LIST,
  CMD_READ_CARD_INFO,
  CMD_SET_DEVICE_TIME,
  CMD_TRANSFER_FILE,
  ClaimedDevice,
  buildCommand,
  nextSequence,
  resetSequence,
  sendCmd
} from './protocol.js';
import { exclusive } from './exclusive.js';
import { FrameCollector } from './frames.js';
import { readIn } from './in-reader.js';
import {
  BatteryStatus,
  ParsedFileEntry,
  StorageCapacity,
  parseFileListResponse,
  stripFileListChunkHeaders,
  tryInterpretBattery,
  tryInterpretStorage
} from './parsers.js';

/**
 * BCD-encode the host's current local time as 7 bytes:
 *   [YY YY MM DD HH MM SS] (each byte two BCD nibbles).
 *
 * Matches the vendor's `to_bcd("YYYYMMDDHHMMSS")` exactly.
 */
function bcdEncodeNow(d: Date = new Date()): Uint8Array {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const s =
    `${d.getFullYear()}` +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds());
  // 14 chars → 7 bytes.
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < s.length; i += 2) {
    out[i / 2] = ((s.charCodeAt(i) - 48) << 4) | (s.charCodeAt(i + 1) - 48);
  }
  return out;
}

/**
 * Run the vendor's full device-init sequence (captured from HiNotes
 * runtime). The HiDock falls into a truncated "warm" state for
 * QUERY_FILE_LIST when not properly initialized, returning fewer
 * entries than it actually has on disk. This sequence puts it in the
 * state where the file list is complete.
 *
 * Each call resets the sequence counter, so every fresh connect starts
 * from sqidx=1 just like the vendor app.
 */
export async function runInitSequence(device: ClaimedDevice): Promise<void> {
  await exclusive(device, async () => {
    resetSequence();
    const opts = { readSize: 4096, timeoutMs: 2000 };
    await sendCmd(device, CMD_QUERY_DEVICE_INFO, null, opts);
    await sendCmd(device, CMD_QUERY_DEVICE_TIME, null, opts);
    await sendCmd(device, CMD_SET_DEVICE_TIME, bcdEncodeNow(), opts);
    await sendCmd(device, CMD_GET_SETTINGS, null, opts);
    await sendCmd(device, CMD_GET_RECORDING_QUALITY, null, opts);
    await sendCmd(device, CMD_READ_CARD_INFO, null, opts);
    await sendCmd(device, CMD_GET_BATTERY_STATUS, null, opts);
  });
}

/** List recordings on the device, sorted latest-first. */
export async function listFiles(device: ClaimedDevice): Promise<ParsedFileEntry[]> {
  // Uses the v2 sender so the sequence number auto-increments off the
  // counter the init sequence already advanced. Hard-coding seq=14
  // (the legacy compat behavior) collides with init's seq=1-7 and
  // appears to put the device into the truncated-response state.
  const response = await exclusive(device, () =>
    sendCmd(device, CMD_QUERY_FILE_LIST, null, { multiChunk: true, readSize: 32768 })
  );
  if (!response || response.length <= 12) return [];

  // Device fragments the file list across multiple ~4KB chunks, each
  // prefixed with a 12-byte `12 34 00 04 ...` header. The first one is
  // the outer response (we slice it off below); the rest get spliced
  // into the data — including mid-filename for unlucky records that
  // straddle a chunk boundary. Strip all of them before parsing.
  const cleanPayload = stripFileListChunkHeaders(response.slice(12));
  // Re-prepend a 12-byte stub so parseFileListResponse's `.slice(12)`
  // works the same way as before.
  const cleaned = new Uint8Array(12 + cleanPayload.length);
  cleaned.set(cleanPayload, 12);
  return parseFileListResponse(cleaned);
}

/**
 * Query storage usage. Init already runs READ_CARD_INFO, so this is the
 * on-demand refresh path (called from the storage panel + before each
 * List Files). Single sendCmd via the auto-increment counter.
 */
export async function getStorageInfo(
  device: ClaimedDevice
): Promise<StorageCapacity | null> {
  const response = await exclusive(device, () => sendCmd(device, CMD_READ_CARD_INFO));
  if (!response || response.length < 16) return null;
  return tryInterpretStorage(response.slice(12));
}

/** Query battery status (charge state + percent + voltage). */
export async function getBatteryStatus(
  device: ClaimedDevice
): Promise<BatteryStatus | null> {
  const response = await exclusive(device, () => sendCmd(device, CMD_GET_BATTERY_STATUS));
  if (!response || response.length < 18) return null;
  return tryInterpretBattery(response.slice(12));
}

/** Hook for the UI to render speed / ETA while a download is in flight. */
export interface DownloadProgress {
  /** Total bytes received so far (after header stripping). */
  bytesReceived: number;
  /** Bytes received in the most recent chunk (for rolling-window speed calc). */
  chunkBytes: number;
}

export interface DownloadOptions {
  /** Called after every received chunk. */
  onProgress?: (p: DownloadProgress) => void;
  /** External abort signal — flip to true to short-circuit the loop. */
  shouldAbort?: () => boolean;
  /**
   * Size from the file list. When known, the download ends as soon as that
   * many bytes have arrived, and fails if fewer do.
   */
  expectedSize?: number;
}

/**
 * Download a single recording's bytes, exactly as stored on the device: Ogg
 * Opus or MP3 depending on firmware — see DEVICE_NOTES.md.
 *
 * Throws rather than returning a partial file if the download is stopped, or
 * ends before `expectedSize` bytes arrived.
 */
export function downloadFile(
  device: ClaimedDevice,
  filename: string,
  options: DownloadOptions = {}
): Promise<Uint8Array> {
  return exclusive(device, () => transferFile(device, filename, options));
}

async function transferFile(
  device: ClaimedDevice,
  filename: string,
  options: DownloadOptions
): Promise<Uint8Array> {
  // The device expects a GET_SETTINGS request before each transfer. It
  // doesn't always answer, so the response is ignored.
  await sendCmd(device, CMD_GET_SETTINGS, null, { timeoutMs: 1000 });
  await sleep(100);

  const sequence = nextSequence();
  const request = buildCommand(
    CMD_TRANSFER_FILE,
    new TextEncoder().encode(filename),
    sequence
  );
  await device.transferOut(HIDOCK_P1_OUT_ENDPOINT, request as BufferSource);

  const expected = options.expectedSize ?? 0;
  const frames = new FrameCollector(CMD_TRANSFER_FILE, sequence);
  const bodies: Uint8Array[] = [];
  let received = 0;
  let consecutiveEmpty = 0;
  const MAX_EMPTY = 3;

  while (consecutiveEmpty < MAX_EMPTY && (expected === 0 || received < expected)) {
    if (options.shouldAbort?.()) throw new Error('Download stopped');

    const timeout = received === 0 ? 10_000 : 2_000;
    const chunk = await readIn(device, HIDOCK_P1_IN_ENDPOINT, 8192, timeout);
    if (!chunk || chunk.length === 0) {
      if (!chunk && received === 0) break;
      consecutiveEmpty++;
      await sleep(100);
      continue;
    }
    consecutiveEmpty = 0;

    let chunkBytes = 0;
    for (const body of frames.push(chunk)) {
      bodies.push(body);
      chunkBytes += body.length;
    }
    received += chunkBytes;
    if (chunkBytes > 0) options.onProgress?.({ bytesReceived: received, chunkBytes });
  }

  if (received === 0) throw new Error('No data received');
  if (expected > 0 && received !== expected) {
    throw new Error(`Size mismatch: got ${received} bytes, expected ${expected}`);
  }

  const out = new Uint8Array(received);
  let offset = 0;
  for (const body of bodies) {
    out.set(body, offset);
    offset += body.length;
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
