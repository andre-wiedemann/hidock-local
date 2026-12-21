import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { oggToMp3 } from '../../src/main/audio-convert';
import { ffmpegStatic } from '../../src/main/ffmpeg';

function ffmpeg(args: string[], input?: Uint8Array): { stdout: Buffer; stderr: string } {
  const r = spawnSync(ffmpegStatic!, ['-hide_banner', ...args], { input, maxBuffer: 1 << 26 });
  return { stdout: r.stdout, stderr: r.stderr.toString() };
}

describe('oggToMp3', () => {
  it('turns a device-style Opus recording, trailer included, into a decodable MP3', async () => {
    const opus = ffmpeg([
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-ac', '1', '-c:a', 'libopus', '-b:a', '16k', '-f', 'ogg', 'pipe:1'
    ]).stdout;
    const recording = Buffer.concat([opus, Buffer.from('HiDockVM\0\0\0\0')]);

    const mp3 = await oggToMp3(recording);

    const { stdout: pcm, stderr } = ffmpeg(
      ['-v', 'info', '-f', 'mp3', '-i', 'pipe:0', '-ar', '16000', '-f', 's16le', 'pipe:1'],
      mp3
    );
    expect(stderr).toMatch(/Audio: mp3.*mono/);
    expect(stderr).not.toMatch(/Header missing|Invalid data/);
    expect(pcm.length / 2 / 16000).toBeCloseTo(3, 0);
  });

  it('rejects data ffmpeg cannot decode', async () => {
    await expect(oggToMp3(Buffer.from('not an ogg stream'))).rejects.toThrow('MP3 conversion failed');
  });
});
