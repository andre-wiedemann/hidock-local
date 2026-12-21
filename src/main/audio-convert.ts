import { spawn } from 'node:child_process';
import { ffmpegStatic } from './ffmpeg.js';

const MP3_BYTES_PER_SEC = 64_000 / 8;

const OGG_PAGE_HEADER_LEN = 27;
const OGG_END_OF_STREAM = 0x04;

/**
 * Length of an Ogg Opus recording: its last page holds the end position in
 * 48 kHz samples. Throws unless whole, consecutively numbered pages run from
 * the first byte up to one marked as the end of the stream. What follows that
 * page is the device's trailer.
 */
function opusDurationSec(ogg: Uint8Array): number {
  const buf = Buffer.from(ogg.buffer, ogg.byteOffset, ogg.byteLength);
  let lastPage = -1;
  let pageCount = 0;
  let pos = 0;
  // Step from page to page: 'OggS' can also occur inside audio or the trailer.
  while (
    pos + OGG_PAGE_HEADER_LEN <= buf.length &&
    buf.toString('latin1', pos, pos + 4) === 'OggS' &&
    buf.readUInt32LE(pos + 18) === pageCount
  ) {
    lastPage = pos;
    pageCount++;
    const bodyStart = pos + OGG_PAGE_HEADER_LEN + buf[pos + 26];
    pos = buf
      .subarray(pos + OGG_PAGE_HEADER_LEN, bodyStart)
      .reduce((end, segmentLen) => end + segmentLen, bodyStart);
  }
  if (lastPage < 0 || pos > buf.length || !(buf[lastPage + 5] & OGG_END_OF_STREAM)) {
    throw new Error('MP3 conversion failed: part of the recording is missing or damaged');
  }
  return Number(buf.readBigInt64LE(lastPage + 6)) / 48_000;
}

/**
 * Convert an Ogg Opus recording to 64 kb/s CBR MP3 with the bundled ffmpeg.
 * Rejects if any part of the recording is missing or can't be decoded.
 */
export async function oggToMp3(ogg: Uint8Array): Promise<Uint8Array> {
  const expected = opusDurationSec(ogg);
  return new Promise((resolve, reject) => {
    if (!ffmpegStatic) {
      reject(new Error('ffmpeg-static did not provide a binary path'));
      return;
    }
    const proc = spawn(ffmpegStatic, [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 'ogg',
      '-i', 'pipe:0',
      '-c:a', 'libmp3lame',
      '-b:a', '64k',
      // The Xing header needs a seekable output; CBR players don't need it.
      '-write_xing', '0',
      '-f', 'mp3',
      'pipe:1'
    ]);
    const out: Buffer[] = [];
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    proc.on('error', reject);
    proc.on('close', (code) => {
      const fail = (reason: string): void => reject(new Error(`MP3 conversion failed: ${reason}`));
      // ffmpeg skips damaged parts and still exits 0, leaving a shorter file.
      // It normally logs that; the length check catches what it doesn't.
      if (code !== 0 || stderr) return fail(stderr.trim() || `ffmpeg exited with code ${code}`);
      const mp3 = Buffer.concat(out);
      const actual = mp3.length / MP3_BYTES_PER_SEC;
      if (actual < expected - 0.1) {
        return fail(`got ${actual.toFixed(1)} s of audio, expected ${expected.toFixed(1)} s`);
      }
      resolve(mp3);
    });
    // ffmpeg closing stdin early surfaces through its exit code instead.
    proc.stdin.on('error', () => {});
    proc.stdin.end(ogg);
  });
}
