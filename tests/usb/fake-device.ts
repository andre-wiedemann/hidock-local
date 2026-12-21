import { buildCommand } from '../../src/renderer/src/usb/protocol';

type Responder = (command: number, sequence: number, body: Uint8Array) => Uint8Array[];

/**
 * In-memory stand-in for the HiDock's bulk endpoints. Like the USB stack, it
 * serves transferIn calls strictly in order and never cancels one, so a read
 * the app gave up on still consumes the next data. A transfer ends when it is
 * full or at the end of a device write (short packet).
 */
export class FakeDevice {
  private readonly outbox: Uint8Array[] = [];
  private readonly reads: Array<{ size: number; resolve: (r: USBInTransferResult) => void }> = [];

  constructor(private readonly respond: Responder) {}

  async transferOut(_endpoint: number, data: BufferSource): Promise<USBOutTransferResult> {
    const packet = data as Uint8Array;
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    this.send(...this.respond(view.getUint16(2), view.getUint32(4), packet.slice(12)));
    return { status: 'ok', bytesWritten: packet.length } as USBOutTransferResult;
  }

  transferIn(_endpoint: number, size: number): Promise<USBInTransferResult> {
    return new Promise((resolve) => {
      this.reads.push({ size, resolve });
      this.flush();
    });
  }

  send(...writes: Uint8Array[]): void {
    this.outbox.push(...writes);
    this.flush();
  }

  private flush(): void {
    while (this.reads.length > 0 && this.outbox.length > 0) {
      const { size, resolve } = this.reads.shift()!;
      const next = this.outbox.shift()!;
      if (next.length > size) this.outbox.unshift(next.slice(size));
      const data = next.slice(0, size);
      resolve({ status: 'ok', data: new DataView(data.buffer) } as USBInTransferResult);
    }
  }
}

export function asUsb(device: FakeDevice): USBDevice {
  return device as unknown as USBDevice;
}

/** A device response frame: same header layout as a command. */
export function frame(command: number, sequence: number, body: Uint8Array): Uint8Array {
  return buildCommand(command, body, sequence);
}

/** Split a recording into 8180-byte frames, sent as one continuous write. */
export function transferFrames(sequence: number, content: Uint8Array): Uint8Array {
  const frames: Uint8Array[] = [];
  for (let i = 0; i < content.length; i += 8180) {
    frames.push(frame(0x0005, sequence, content.slice(i, i + 8180)));
  }
  return new Uint8Array(Buffer.concat(frames));
}
