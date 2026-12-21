import { spawn } from 'node:child_process';
import { ffmpegStatic } from './ffmpeg.js';

/** Convert an Ogg Opus recording to 64 kb/s CBR MP3 with the bundled ffmpeg. */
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
      if (code === 0 && out.length > 0) resolve(Buffer.concat(out));
      else reject(new Error(`MP3 conversion failed: ${stderr.trim() || `ffmpeg exited with code ${code}`}`));
    });
    // ffmpeg closing stdin early surfaces through its exit code instead.
    proc.stdin.on('error', () => {});
    proc.stdin.end(ogg);
  });
}
