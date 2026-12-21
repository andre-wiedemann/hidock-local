import type { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CONTENT = Buffer.from(Uint32Array.from({ length: 1 << 20 }, (_, i) => i).buffer);
const MODEL = {
  name: 'tiny',
  displayName: 'Tiny',
  sizeBytes: CONTENT.length,
  recommendation: '',
  sha256: createHash('sha256').update(CONTENT).digest('hex')
};

const env = vi.hoisted(() => ({
  dir: '',
  url: '',
  onHashStart: (): void => {},
  onSpawn: (): void => {}
}));

vi.mock('electron', () => ({ app: { getPath: () => env.dir } }));
vi.mock('../../src/main/whisper/catalog', () => ({
  MODEL_CATALOG: [MODEL],
  findEntry: (name: string) => (name === MODEL.name ? MODEL : undefined),
  modelUrl: () => env.url
}));
// Any existing file: these tests stop before whisper-cli would run.
vi.mock('../../src/main/whisper/binary', () => ({ findWhisperBinary: () => process.execPath }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    createReadStream: (...args: Parameters<typeof fs.createReadStream>) => {
      env.onHashStart();
      return fs.createReadStream(...args);
    }
  };
});

// Runs the real processes; only reports that one was started.
vi.mock('node:child_process', async (importOriginal) => {
  const childProcess = await importOriginal<typeof import('node:child_process')>();
  return {
    ...childProcess,
    spawn: (...args: Parameters<typeof spawn>) => {
      env.onSpawn();
      return childProcess.spawn(...args);
    }
  };
});

const { cancelDownload, downloadModel, isDownloading } = await import('../../src/main/whisper/download');
const { deleteModel } = await import('../../src/main/whisper/models');
const { cancelTranscribe, transcribe } = await import('../../src/main/whisper/transcribe');

describe('model files', () => {
  let server: Server;
  /** Responses sent half the file and left waiting while `stall` is on. */
  let stalled: ServerResponse[];
  let stall: boolean;
  let modelFile: string;

  beforeEach(async () => {
    env.dir = await mkdtemp(join(tmpdir(), 'hidock-models-'));
    env.onHashStart = () => {};
    env.onSpawn = () => {};
    modelFile = join(env.dir, 'models', 'ggml-tiny.bin');
    stalled = [];
    stall = false;
    server = createServer((_req, res) => {
      res.setHeader('content-length', CONTENT.length);
      if (stall) {
        res.write(CONTENT.subarray(0, CONTENT.length / 2));
        stalled.push(res);
      } else res.end(CONTENT);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    env.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(env.dir, { recursive: true, force: true });
  });

  /** Start a download and wait until it has stalled halfway. */
  async function startStalled(): Promise<{ done: Promise<string> }> {
    stall = true;
    const before = stalled.length;
    const done = downloadModel('tiny', () => {});
    done.catch(() => {});
    await vi.waitFor(() => expect(stalled.length).toBe(before + 1));
    return { done };
  }

  it('a download restarted after a cancel completes, and stays cancellable meanwhile', async () => {
    const first = await startStalled();
    cancelDownload('tiny');
    const second = await startStalled();
    await expect(first.done).rejects.toThrow();
    expect(isDownloading('tiny')).toBe(true);

    stalled[1].end(CONTENT.subarray(CONTENT.length / 2));
    await second.done;
    expect(CONTENT.equals(await readFile(modelFile))).toBe(true);
    expect(await readdir(join(env.dir, 'models'))).toEqual(['ggml-tiny.bin']);
    expect(isDownloading('tiny')).toBe(false);
  });

  it('a download cancelled during verification is not installed', async () => {
    env.onHashStart = () => cancelDownload('tiny');
    await expect(downloadModel('tiny', () => {})).rejects.toThrow();
    expect(await readdir(join(env.dir, 'models'))).toEqual([]);
  });

  /** Transcribe a file that isn't audio, so whisper-cli is never reached. */
  async function run(): Promise<unknown> {
    const audioPath = join(env.dir, 'audio.mp3');
    await writeFile(audioPath, 'not audio');
    return transcribe(
      { requestId: 'r1', audioPath, modelName: 'tiny', formats: ['txt'], basePath: join(env.dir, 'audio') },
      () => {}
    );
  }

  it('a transcription cancelled before decoding starts no further process', async () => {
    await downloadModel('tiny', () => {});
    let spawned = 0;

    env.onHashStart = () => cancelTranscribe('r1');
    env.onSpawn = () => void spawned++;
    await expect(run()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(spawned, 'processes started after cancelling the model check').toBe(0);

    env.onHashStart = () => {};
    env.onSpawn = () => {
      spawned++;
      cancelTranscribe('r1');
    };
    await expect(run()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(spawned, 'only the duration probe').toBe(1);
  });

  it('a damaged model is refused until it is deleted and downloaded again', async () => {
    const damaged = Buffer.from(CONTENT);
    damaged[1000] ^= 0xff;
    await mkdir(join(env.dir, 'models'));
    await writeFile(modelFile, damaged);

    await expect(run()).rejects.toThrow('Tiny model file is damaged. Delete it');

    await deleteModel('tiny');
    await downloadModel('tiny', () => {});
    // Past the model check: it now fails on the deliberately invalid audio.
    await expect(run()).rejects.toMatchObject({ code: 'FFMPEG_FAILED' });
  });
});
