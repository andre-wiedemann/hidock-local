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

  it('fails when the transfer breaks off within a frame and the size is unknown', async () => {
    let cut = 500;
    const device = new FakeDevice((command, seq) => {
      if (command !== TRANSFER_FILE) return [];
      const stream = transferFrames(seq, CONTENT);
      return [stream.slice(0, stream.length - cut)];
    });
    // Within the last body, then within the last header.
    await expect(settle(downloadFile(asUsb(device), NAME))).rejects.toThrow('Download incomplete');
    cut = 1234 + 5;
    await expect(settle(downloadFile(asUsb(device), NAME))).rejects.toThrow('Download incomplete');

    cut = 0;
    expect(same(await settle(downloadFile(asUsb(device), NAME)), CONTENT)).toBe(true);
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

  it.each([
    ['unknown', undefined],
    ['known', CONTENT.length]
  ])('fails a partial download of %s size stopped during its last read', async (_, expectedSize) => {
    const device = new FakeDevice((command, seq) =>
      command === TRANSFER_FILE ? [transferFrames(seq, CONTENT.slice(0, 2 * 8180))] : []
    );
    let stop = false;
    const download = downloadFile(asUsb(device), NAME, { expectedSize, shouldAbort: () => stop });
    download.catch(() => {});
    // 1.1 s of preparation, then the last of three silent 2 s reads starts at 5.3 s.
    await vi.advanceTimersByTimeAsync(6000);
    stop = true;
    await expect(settle(download)).rejects.toThrow('Download stopped');
  });

  it('keeps a file that was already complete when it was stopped', async () => {
    const device = new FakeDevice((command, seq) =>
      command === TRANSFER_FILE ? [transferFrames(seq, CONTENT)] : []
    );
    let stop = false;
    const data = await settle(
      downloadFile(asUsb(device), NAME, {
        expectedSize: CONTENT.length,
        shouldAbort: () => stop,
        onProgress: ({ bytesReceived }) => (stop = bytesReceived === CONTENT.length)
      })
    );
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

  it('are not mixed into a file list that has already started', async () => {
    const old = frame(FILE_LIST, 0, fileListBody('2026Dec01-120000-Rec50.hda', 5000));
    const body = fileListBody(NAME, 6000);
    const usb = asUsb(
      new FakeDevice((command, seq) => [
        frame(command, seq, body.slice(0, 20)),
        old,
        // Also when it shares a transfer with the rest of the current list.
        new Uint8Array([...old, ...frame(command, seq, body.slice(20)), ...old])
      ])
    );
    expect(await settle(listFiles(usb))).toEqual([{ name: NAME, size: 6000 }]);
  });
});

describe('listFiles', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('fails on a list that breaks off within a frame, and works again afterwards', async () => {
    let cut = 10;
    const device = new FakeDevice((command, seq) => {
      const response = frame(command, seq, fileListBody(NAME, 6000));
      return [response.slice(0, response.length - cut)];
    });
    await expect(settle(listFiles(asUsb(device)))).rejects.toThrow('incomplete response');
    cut = 0;
    expect(await settle(listFiles(asUsb(device)))).toEqual([{ name: NAME, size: 6000 }]);
  });

  it.each([
    ['in one burst', 4000, (frames: Uint8Array[]) => [new Uint8Array(Buffer.concat(frames))]],
    ['frame by frame', 4000, (frames: Uint8Array[]) => frames],
    ['in many tiny frames', 100, (frames: Uint8Array[]) => frames],
    ['with empty packets in between', 4000, (frames: Uint8Array[]) => frames.flatMap((f) => [f, new Uint8Array(0)])]
  ])('returns every entry of a long list sent %s', async (_, frameSize, toWrites) => {
    const entries = Array.from({ length: 1000 }, (_, i) => fileListBody(`2026Dec03-150138-Rec${i + 100}.hda`, 6000));
    const body = new Uint8Array(Buffer.concat(entries));
    const device = new FakeDevice((command, seq) => {
      const frames: Uint8Array[] = [];
      for (let i = 0; i < body.length; i += frameSize) {
        frames.push(frame(command, seq, body.slice(i, i + frameSize)));
      }
      return toWrites(frames);
    });
    expect(await settle(listFiles(asUsb(device)))).toHaveLength(1000);
  });

  it('returns every entry when the device pauses between frames', async () => {
    // Longer in total than any single wait, so each frame has to extend it.
    const names = Array.from({ length: 6 }, (_, i) => `2026Dec03-150138-Rec${i + 10}.hda`);
    const device = new FakeDevice((command, seq) => {
      names.forEach((name, i) =>
        setTimeout(() => device.send(frame(command, seq, fileListBody(name, 6000)), new Uint8Array(0)), i * 2000)
      );
      return [];
    });
    expect(await settle(listFiles(asUsb(device)))).toHaveLength(names.length);
  });

  it('fails when a transfer fails partway, and works again afterwards', async () => {
    const body = fileListBody(NAME, 6000);
    const other = fileListBody('2026Dec01-120000-Rec50.hda', 5000);
    const device = new FakeDevice((command, seq) => [frame(command, seq, body), frame(command, seq, other)]);
    const transferIn = device.transferIn.bind(device);
    let reads = 0;
    device.transferIn = (endpoint, size) =>
      ++reads === 2
        ? Promise.resolve({ status: 'stall' } as USBInTransferResult)
        : transferIn(endpoint, size);

    await expect(settle(listFiles(asUsb(device)))).rejects.toThrow('USB transfer failed: stall');
    expect(await settle(listFiles(asUsb(device)))).toHaveLength(2);
  });
});

describe('a device that keeps sending empty packets', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /**
   * For a minute, every read finds an empty packet waiting behind any real
   * data. Only the clock moves, so no read ever loses to its timeout.
   */
  function floodedDevice(respond: ConstructorParameters<typeof FakeDevice>[0]): USBDevice {
    const device = new FakeDevice(respond);
    const transferIn = device.transferIn.bind(device);
    const end = Date.now() + 60_000;
    device.transferIn = (endpoint, size) => {
      if (Date.now() < end) {
        vi.setSystemTime(Date.now() + 10);
        device.send(new Uint8Array(0));
      }
      return transferIn(endpoint, size);
    };
    return asUsb(device);
  }

  it.each<[string, (usb: USBDevice) => Promise<unknown>, unknown]>([
    ['file list', listFiles, []],
    ['storage reading', getStorageInfo, null],
    ['download', (usb) => downloadFile(usb, NAME).catch((err: Error) => err.message), 'No data received']
  ])('does not hold up a %s', async (_, operation, result) => {
    const start = Date.now();
    expect(await settle(operation(floodedDevice(() => [])))).toEqual(result);
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it('still returns the file list, and the next one too', async () => {
    const usb = floodedDevice((command, seq) => [frame(command, seq, fileListBody(NAME, 6000))]);
    const start = Date.now();
    expect(await settle(listFiles(usb))).toEqual([{ name: NAME, size: 6000 }]);
    expect(await settle(listFiles(usb))).toEqual([{ name: NAME, size: 6000 }]);
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});
