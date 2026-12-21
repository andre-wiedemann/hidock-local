// Splits the device's IN byte stream into protocol frames:
//
//   [0..1]   magic 0x12 0x34
//   [2..3]   command (BE uint16)
//   [4..7]   sequence index, echoed from the request (BE uint32)
//   [8..11]  body length (BE uint32)
//   [12..]   body
//
// Frame boundaries come from the length field, never from transfer
// boundaries: one transferIn can hold several frames or part of one.

import { PROTOCOL_MAGIC } from '../../../shared/types.js';

const HEADER_LEN = 12;

// Real frames top out at 8192 bytes. A larger length means we matched the
// magic inside leftover body bytes rather than at a real header.
const MAX_BODY_LEN = 64 * 1024;

/** True if `data` starts with a frame answering the given request. */
export function isResponseTo(data: Uint8Array, command: number, sequence: number): boolean {
  if (data.length < HEADER_LEN) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return (
    data[0] === PROTOCOL_MAGIC[0] &&
    data[1] === PROTOCOL_MAGIC[1] &&
    view.getUint16(2) === command &&
    view.getUint32(4) === sequence
  );
}

/**
 * Collects the bodies of the frames answering one request. Frames for other
 * commands or sequences (late responses, the tail of a stopped download) are
 * dropped.
 */
export class FrameCollector {
  private buffer = new Uint8Array(0);

  constructor(
    private readonly command: number,
    private readonly sequence: number
  ) {}

  /** True if the bytes received so far end partway through a frame. */
  get hasUnfinishedFrame(): boolean {
    return this.buffer.length > 0;
  }

  /** Add received bytes; returns the matching bodies completed by them. */
  push(chunk: Uint8Array): Uint8Array[] {
    const buf = new Uint8Array(this.buffer.length + chunk.length);
    buf.set(this.buffer);
    buf.set(chunk, this.buffer.length);
    const view = new DataView(buf.buffer);

    const bodies: Uint8Array[] = [];
    let pos = 0;
    while (pos + HEADER_LEN <= buf.length) {
      const bodyLen = view.getUint32(pos + 8);
      if (
        buf[pos] !== PROTOCOL_MAGIC[0] ||
        buf[pos + 1] !== PROTOCOL_MAGIC[1] ||
        bodyLen > MAX_BODY_LEN
      ) {
        pos++;
        continue;
      }
      const end = pos + HEADER_LEN + bodyLen;
      if (end > buf.length) break;
      if (
        view.getUint16(pos + 2) === this.command &&
        view.getUint32(pos + 4) === this.sequence
      ) {
        bodies.push(buf.slice(pos + HEADER_LEN, end));
      }
      pos = end;
    }
    this.buffer = buf.slice(pos);
    return bodies;
  }
}
