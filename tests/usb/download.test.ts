import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadFile, getStorageInfo, listFiles } from '../../src/renderer/src/usb/commands';
import { asUsb, FakeDevice, frame, transferFrames } from './fake-device';

const GET_SETTINGS = 0x000b;
const FILE_LIST = 0x0004;
const TRANSFER_FILE = 0x0005;
const CARD_INFO = 0x0010;
const NAME = '2026Dec03-150138-Rec62.hda';

// Three full frames plus a short one, no repeating pattern at frame size.
const CONTENT = Uint8Array.from({ length: 3 * 8180 + 1234 }, (_, i) => (i * 7 + (i >> 8)) & 0xff);

function fileListBody(name: string, size: number): Uint8Array {
  const body = new Uint8Array(4 + name.length + 28);
  body.set([0x05, 0x00, 0x00, 0x1b]);
  body.set(new TextEncoder().encode(name), 4);
  new DataView(body.buffer).setUint32(4 + name.length + 1, size);
  return body;
}

/** Storage response body: free and total MiB. */
function cardInfoBody(freeMib: number, totalMib: number): Uint8Array {
  const body = new Uint8Array(28);
  new DataView(body.buffer).setUint32(0, freeMib);
  new DataView(body.buffer).setUint32(4, totalMib);
  return body;
}

/** Run to completion on fake time, so read timeouts cost nothing. */
async function settle<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  await vi.runAllTimersAsync();
  return promise;
}

function same(actual: Uint8Array, expected: Uint8Array): boolean {
  return Buffer.compare(actual, expected) === 0;
}

describe('downloadFile', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each([
    ['answers', true],
    ['ignores', false]
  ])('returns the whole file after a listing when the device %s the prep request', async (_, answersPrep) => {
    const device = new FakeDevice((command, seq) => {
      if (command === FILE_LIST) return [frame(command, seq, fileListBody(NAME, CONTENT.length))];
      if (command === TRANSFER_FILE) return [transferFrames(seq, CONTENT)];
      return answersPrep ? [frame(command, seq, new Uint8Array(8))] : [];
    });

    const [entry] = await settle(listFiles(asUsb(device)));
    expect(entry).toEqual({ name: NAME, size: CONTENT.length });

    const data = await settle(downloadFile(asUsb(device), NAME, { expectedSize: entry.size }));
    expect(data.length).toBe(CONTENT.length);
    expect(same(data, CONTENT)).toBe(true);
  });

  it('returns the whole file when the size is unknown', async () => {
    const device = new FakeDevice((command, seq) =>
      command === TRANSFER_FILE ? [transferFrames(seq, CONTENT)] : []
    );
    const data = await settle(downloadFile(asUsb(device), NAME));
    expect(same(data, CONTENT)).toBe(true);
  });

  it('fails when fewer bytes than expected arrive', async () => {
    const device = new FakeDevice((command, seq) =>
      command === TRANSFER_FILE ? [transferFrames(seq, CONTENT.slice(0, 8180))] : []
    );
    await expect(
      settle(downloadFile(asUsb(device), NAME, { expectedSize: CONTENT.length }))
    ).rejects.toThrow(`Size mismatch: got 8180 bytes, expected ${CONTENT.length}`);
  });

  it('rejects a stopped download and keeps its leftover frames out of the next one', async () => {
    const other = CONTENT.map((b) => b ^ 0xff);
    const contents = [other, CONTENT];
    const device = new FakeDevice((command, seq) => {
      if (command === TRANSFER_FILE) return [transferFrames(seq, contents.shift()!)];
      return command === GET_SETTINGS ? [frame(command, seq, new Uint8Array(8))] : [];
    });

    let stop = false;
    await expect(
      settle(
        downloadFile(asUsb(device), 'other.hda', {
          expectedSize: other.length,
          shouldAbort: () => stop,
          onProgress: () => (stop = true)
        })
      )
    ).rejects.toThrow('Download stopped');

    const data = await settle(downloadFile(asUsb(device), NAME, { expectedSize: CONTENT.length }));
    expect(same(data, CONTENT)).toBe(true);
  });

  it('keeps overlapping operations on one device apart', async () => {
    const files = new Map([
      ['a.hda', CONTENT],
      ['b.hda', CONTENT.map((b) => b ^ 0xff)]
    ]);
    const device = new FakeDevice((command, seq, body) => {
      if (command === TRANSFER_FILE) {
        return [transferFrames(seq, files.get(new TextDecoder().decode(body))!)];
      }
      if (command === FILE_LIST) return [frame(command, seq, fileListBody(NAME, CONTENT.length))];
      return [frame(command, seq, command === CARD_INFO ? cardInfoBody(400, 1000) : new Uint8Array(8))];
    });
    const usb = asUsb(device);

    const [a, list, storage, b] = await settle(
      Promise.all([
        downloadFile(usb, 'a.hda', { expectedSize: CONTENT.length }),
        listFiles(usb),
        getStorageInfo(usb),
        downloadFile(usb, 'b.hda', { expectedSize: CONTENT.length })
      ])
    );

    expect(same(a, files.get('a.hda')!)).toBe(true);
    expect(list).toEqual([{ name: NAME, size: CONTENT.length }]);
    expect(storage?.usedBytes).toBe(600 * 1024 * 1024);
    expect(same(b, files.get('b.hda')!)).toBe(true);
  });

  it('runs the next operation after one fails', async () => {
    let answer = false;
    const device = new FakeDevice((command, seq) =>
      command === TRANSFER_FILE && answer ? [transferFrames(seq, CONTENT)] : []
    );
    await expect(settle(downloadFile(asUsb(device), NAME))).rejects.toThrow('No data received');
    answer = true;
    expect(same(await settle(downloadFile(asUsb(device), NAME)), CONTENT)).toBe(true);
  });
});

describe('late responses', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Answers nothing at first, then sends the late reply just before the real one. */
  function lateDevice(command: number, late: Uint8Array, current: Uint8Array): USBDevice {
    let firstSeq = 0;
    return asUsb(
      new FakeDevice((_, seq) => {
        if (!firstSeq) {
          firstSeq = seq;
          return [];
        }
        return [frame(command, firstSeq, late), frame(command, seq, current)];
      })
    );
  }

  it('are not taken for the current storage reading', async () => {
    const usb = lateDevice(CARD_INFO, cardInfoBody(900, 1000), cardInfoBody(400, 1000));
    expect(await settle(getStorageInfo(usb))).toBeNull();
    expect((await settle(getStorageInfo(usb)))?.usedBytes).toBe(600 * 1024 * 1024);
  });

  it('are not taken for the current file list', async () => {
    const old = '2026Dec01-120000-Rec50.hda';
    const usb = lateDevice(FILE_LIST, fileListBody(old, 5000), fileListBody(NAME, 6000));
    expect(await settle(listFiles(usb))).toEqual([]);
    expect(await settle(listFiles(usb))).toEqual([{ name: NAME, size: 6000 }]);
  });
});
