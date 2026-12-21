import { spawn } from 'node:child_process';
import { ffmpegStatic } from './ffmpeg.js';

const MP3_BYTES_PER_SEC = 64_000 / 8;

/** Length of an Ogg Opus stream: its last page holds the end position in 48 kHz samples. */
function opusDurationSec(ogg: Uint8Array): number {
  const buf = Buffer.from(ogg.buffer, ogg.byteOffset, ogg.byteLength);
  return Number(buf.readBigInt64LE(buf.lastIndexOf('OggS') + 6)) / 48_000;
}

/**
 * Convert an Ogg Opus recording to 64 kb/s CBR MP3 with the bundled ffmpeg.
 * Rejects if any part of the recording can't be decoded.
 */
export function oggToMp3(ogg: Uint8Array): Promise<Uint8Array> {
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
      // It logs most damage, but not a missing page, so check the length too.
      if (code !== 0 || stderr) return fail(stderr.trim() || `ffmpeg exited with code ${code}`);
      const mp3 = Buffer.concat(out);
      const expected = opusDurationSec(ogg);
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
