import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fetchVerified } from '../../src/main/whisper/fetch-verified';

const CONTENT = Buffer.from(Uint32Array.from({ length: 1 << 20 }, (_, i) => i).buffer);
const SHA256 = createHash('sha256').update(CONTENT).digest('hex');

describe('fetchVerified', () => {
  let dir: string;
  let server: Server;
  let url: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hidock-fetch-'));
    server = createServer((_req, res) => {
      res.setHeader('content-length', CONTENT.length);
      res.end(CONTENT);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  it('saves the file and reports progress up to the full size', async () => {
    const dest = join(dir, 'model.bin');
    let last: [number, number] = [0, 0];
    const size = await fetchVerified({
      url,
      dest,
      sha256: SHA256,
      onProgress: (received, total) => (last = [received, total])
    });
    expect(size).toBe(CONTENT.length);
    expect(last).toEqual([CONTENT.length, CONTENT.length]);
    expect(CONTENT.equals(await readFile(dest))).toBe(true);
    expect(await readdir(dir)).toEqual(['model.bin']);
  });

  it('rejects a file whose checksum differs and leaves nothing behind', async () => {
    await expect(
      fetchVerified({ url, dest: join(dir, 'model.bin'), sha256: '0'.repeat(64) })
    ).rejects.toThrow('Checksum mismatch');
    expect(await readdir(dir)).toEqual([]);
  });
});
