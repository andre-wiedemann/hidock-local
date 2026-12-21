import { describe, expect, it } from 'vitest';
import { FrameCollector, isResponseTo } from '../../src/renderer/src/usb/frames';
import {
  GET_SETTINGS_RESPONSE,
  TRANSFER_BODY_START,
  TRANSFER_HEADER
} from '../fixtures/device-capture';
import { frame } from './fake-device';

const CMD = 0x0005;
const SEQ = 9;

function collect(chunks: Uint8Array[]): number[] {
  const collector = new FrameCollector(CMD, SEQ);
  return chunks.flatMap((c) => collector.push(c)).flatMap((b) => Array.from(b));
}

describe('captured device responses', () => {
  it('matches a response to its own request only', () => {
    expect(isResponseTo(GET_SETTINGS_RESPONSE, 0x000b, 11)).toBe(true);
    expect(isResponseTo(GET_SETTINGS_RESPONSE, 0x000b, 10)).toBe(false);
    expect(isResponseTo(GET_SETTINGS_RESPONSE, 0x0010, 11)).toBe(false);
  });

  it('extracts a transfer body that follows a settings response', () => {
    const body = new Uint8Array(8180);
    body.set(TRANSFER_BODY_START);
    const bodies = new FrameCollector(0x0005, 12).push(
      new Uint8Array([...GET_SETTINGS_RESPONSE, ...TRANSFER_HEADER, ...body])
    );
    expect(bodies).toEqual([body]);
  });
});

describe('FrameCollector', () => {
  const stream = new Uint8Array([
    ...frame(CMD, SEQ, Uint8Array.of(1, 2, 3)),
    ...frame(CMD, SEQ, Uint8Array.of(4))
  ]);

  it('joins bodies regardless of where transfers split the stream', () => {
    for (let cut = 0; cut <= stream.length; cut++) {
      expect(collect([stream.slice(0, cut), stream.slice(cut)]), `cut at ${cut}`).toEqual([1, 2, 3, 4]);
    }
  });

  it('drops frames for other commands and sequences', () => {
    expect(
      collect([frame(0x000b, SEQ, Uint8Array.of(7)), frame(CMD, SEQ - 1, Uint8Array.of(8)), stream])
    ).toEqual([1, 2, 3, 4]);
  });

  it('resynchronises after leftover bytes, even ones containing the magic', () => {
    const leftover = Uint8Array.of(0xaa, 0x12, 0x34, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff);
    expect(collect([leftover, stream])).toEqual([1, 2, 3, 4]);
  });

  it('keeps header-like bytes that are inside a body', () => {
    const body = frame(CMD, SEQ, Uint8Array.of(5));
    expect(collect([frame(CMD, SEQ, body)])).toEqual(Array.from(body));
  });
});
