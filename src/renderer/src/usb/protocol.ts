import {
  HIDOCK_P1_IN_ENDPOINT,
  HIDOCK_P1_OUT_ENDPOINT,
  PROTOCOL_MAGIC
} from '../../../shared/types.js';
import { FrameCollector, isResponseTo } from './frames.js';
import { readIn } from './in-reader.js';

// ─── 16-bit command codes (per HiNotes vendor JS) ───────────────────────
// The header at bytes 2..3 is a single big-endian uint16, not separate
// cmd1/cmd2 bytes. See docs/PROTOCOL_RE_NOTES.md for the full table.

export const CMD_QUERY_DEVICE_INFO     = 0x0001;
export const CMD_QUERY_DEVICE_TIME     = 0x0002;
export const CMD_SET_DEVICE_TIME       = 0x0003;
export const CMD_QUERY_FILE_LIST       = 0x0004;
export const CMD_TRANSFER_FILE         = 0x0005;
export const CMD_QUERY_FILE_COUNT      = 0x0006;
export const CMD_DELETE_FILE           = 0x0007;
export const CMD_GET_SETTINGS          = 0x000b;
export const CMD_SET_SETTINGS          = 0x000c;
export const CMD_GET_FILE_BLOCK        = 0x000d;
export const CMD_READ_CARD_INFO        = 0x0010;
export const CMD_FORMAT_CARD           = 0x0011;
export const CMD_GET_RECORDING_STATUS  = 0x001d;
export const CMD_SET_RECORDING_QUALITY = 0x001e;
export const CMD_GET_RECORDING_QUALITY = 0x001f;
export const CMD_GET_BATTERY_STATUS    = 0x1004;

// ─── Legacy aliases (until call sites migrate) ─────────────────────────
// Byte values are unchanged; only the labels are corrected. We keep the
// old names exported as aliases of the v2 codes so the existing
// commands.ts compiles during the rewrite.

/** @deprecated use CMD_QUERY_DEVICE_INFO */
export const CMD_GROUP_SYSTEM = 0x00;
/** @deprecated The legacy "STORAGE_INIT" was actually GET_BATTERY_STATUS. */
export const CMD_GROUP_STORAGE = 0x10;
/** @deprecated use CMD_QUERY_DEVICE_INFO */
export const SUBCMD_DEVICE_INFO = 0x01;
/** @deprecated use CMD_QUERY_FILE_LIST */
export const SUBCMD_FILE_LIST = 0x04;
/** @deprecated use CMD_TRANSFER_FILE */
export const SUBCMD_DOWNLOAD_FILE = 0x05;
/** @deprecated use CMD_READ_CARD_INFO */
export const SUBCMD_STORAGE_INFO = 0x10;
/** @deprecated this constant historically named "STORAGE_INIT" was GET_BATTERY_STATUS in disguise. */
export const SUBCMD_STORAGE_INIT = 0x04;

// ─── Sequence counter ──────────────────────────────────────────────────
// HiNotes auto-increments a per-session sqidx per command. The device
// uses it to correlate request/response pairs and (we suspect) to gate
// the file-list response state. Reset on every fresh connect.

let sqidx = 0;

export function resetSequence(): void {
  sqidx = 0;
}

export function nextSequence(): number {
  return ++sqidx;
}

export function currentSequence(): number {
  return sqidx;
}

/**
 * Build a 12-byte command header + optional body, matching the vendor
 * format exactly:
 *
 *   [0..1]   magic 0x12 0x34
 *   [2..3]   command (BE uint16)
 *   [4..7]   sequence index (BE uint32)
 *   [8..11]  body length (BE uint32)
 *   [12..]   body bytes
 */
export function buildCommand(
  command: number,
  body: Uint8Array | null = null,
  sequence: number = nextSequence()
): Uint8Array {
  const bodyLen = body?.length ?? 0;
  const packet = new Uint8Array(12 + bodyLen);
  packet[0] = PROTOCOL_MAGIC[0];
  packet[1] = PROTOCOL_MAGIC[1];
  packet[2] = (command >> 8) & 0xff;
  packet[3] = command & 0xff;
  packet[4] = (sequence >> 24) & 0xff;
  packet[5] = (sequence >> 16) & 0xff;
  packet[6] = (sequence >> 8) & 0xff;
  packet[7] = sequence & 0xff;
  packet[8] = (bodyLen >> 24) & 0xff;
  packet[9] = (bodyLen >> 16) & 0xff;
  packet[10] = (bodyLen >> 8) & 0xff;
  packet[11] = bodyLen & 0xff;
  if (body && bodyLen > 0) packet.set(body, 12);
  return packet;
}

/** A USBDevice that's already open + claimed on interface 0. */
export type ClaimedDevice = USBDevice;

interface SendCommandOpts {
  /** Bytes to read back from IN endpoint. Default 512. */
  readSize?: number;
  /** Single-read response timeout in ms. Default 3000. */
  timeoutMs?: number;
  /** If true, join frames until the device goes quiet or `readSize` is reached. */
  multiFrame?: boolean;
}

/**
 * Send a command using the v2 packet format and read the response.
 * The sequence number auto-increments via `nextSequence()` (call
 * `resetSequence()` on connect to start the per-session counter from 0).
 */
export async function sendCmd(
  device: ClaimedDevice,
  command: number,
  body: Uint8Array | null = null,
  opts: SendCommandOpts = {}
): Promise<Uint8Array | null> {
  const readSize = opts.readSize ?? 512;
  const timeoutMs = opts.timeoutMs ?? 3000;

  const sequence = nextSequence();
  const packet = buildCommand(command, body, sequence);
  await device.transferOut(HIDOCK_P1_OUT_ENDPOINT, packet as BufferSource);

  if (opts.multiFrame) {
    return readMultipleFrames(device, command, sequence, readSize);
  }

  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      const response = await readIn(
        device,
        HIDOCK_P1_IN_ENDPOINT,
        readSize,
        Math.max(0, deadline - Date.now())
      );
      if (!response) return null;
      // Skip a late response to an earlier request that had timed out.
      if (isResponseTo(response, command, sequence)) return response;
    }
  } catch {
    // Treat transfer errors as no-data; the caller may retry.
    return null;
  }
}

/**
 * Read a response that spans several frames, and return it as a single one:
 * the first 12 bytes stand in for the header, the rest is the joined bodies.
 * Throws if the response breaks off within a frame.
 */
async function readMultipleFrames(
  device: ClaimedDevice,
  command: number,
  sequence: number,
  readSize: number
): Promise<Uint8Array | null> {
  // Drops late responses to earlier requests, wherever they arrive.
  const frames = new FrameCollector(command, sequence);
  const bodies: Uint8Array[] = [];
  let totalBytes = 0;
  // Always a whole number of USB packets: the read left over at the end of
  // the response is reused by the next command, and an odd size would overflow.
  const TRANSFER_SIZE = 16384;
  // 32 attempts × 16 KB = 512 KB ceiling, with margin for short reads.
  const MAX_ATTEMPTS = 32;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (totalBytes >= readSize && !frames.hasUnfinishedFrame) break;
    try {
      // First read gets a longer window because the device may take a
      // beat to assemble the response. Subsequent reads use 3s — the
      // older 1s budget would cut off mid-list when the device's flash
      // scan paused, dropping tail entries silently.
      const chunk = await readIn(
        device,
        HIDOCK_P1_IN_ENDPOINT,
        TRANSFER_SIZE,
        attempt === 0 ? 5000 : 3000
      );
      if (!chunk || chunk.length === 0) break;

      for (const body of frames.push(chunk)) {
        bodies.push(body);
        totalBytes += body.length;
      }

      // Don't break on short reads — the device sometimes fragments the
      // response into <512-byte trailing pieces while there's still data
      // queued up. Rely on timeouts and the empty-data branch above to
      // detect the actual end of the response.
    } catch {
      // Transfer error — treat as end-of-response.
      break;
    }
  }

  if (frames.hasUnfinishedFrame) {
    throw new Error('The device sent an incomplete response');
  }
  if (bodies.length === 0) return null;
  const out = new Uint8Array(12 + totalBytes);
  let offset = 12;
  for (const body of bodies) {
    out.set(body, offset);
    offset += body.length;
  }
  return out;
}
