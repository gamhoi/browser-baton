import * as esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const root = path.resolve(import.meta.dirname);
const distDir = path.join(root, 'dist');
const extDistDir = path.join(distDir, 'extension');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function createSolidIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const radius = size * 0.44;
  const innerRadius = size * 0.2;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      if (dist <= radius) {
        if (dist <= innerRadius) {
          // Bright cyan core
          raw[idx] = 224;
          raw[idx + 1] = 242;
          raw[idx + 2] = 254;
          raw[idx + 3] = 255;
        } else {
          // Deep indigo-blue ring
          raw[idx] = 37;
          raw[idx + 1] = 99;
          raw[idx + 2] = 235;
          raw[idx + 3] = 255;
        }
      } else {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function main() {
  await fs.rm(distDir, { recursive: true, force: true });
  await fs.mkdir(path.join(distDir, 'server'), { recursive: true });
  await fs.mkdir(path.join(extDistDir, 'popup'), { recursive: true });
  await fs.mkdir(path.join(extDistDir, 'icons'), { recursive: true });

  await Promise.all([
    esbuild.build({
      entryPoints: [path.join(root, 'src/server/index.ts')],
      outfile: path.join(distDir, 'server/index.js'),
      platform: 'node',
      format: 'esm',
      bundle: true,
      packages: 'external',
      target: 'node20',
      sourcemap: true,
      banner: { js: '#!/usr/bin/env node' },
    }),
    esbuild.build({
      entryPoints: [path.join(root, 'src/server/daemon.ts')],
      outfile: path.join(distDir, 'server/daemon.js'),
      platform: 'node',
      format: 'esm',
      bundle: true,
      packages: 'external',
      target: 'node20',
      sourcemap: true,
      banner: { js: '#!/usr/bin/env node' },
    }),
    esbuild.build({
      entryPoints: [path.join(root, 'src/extension/background.ts')],
      outfile: path.join(extDistDir, 'background.js'),
      platform: 'browser',
      format: 'esm',
      bundle: true,
      target: 'chrome120',
      sourcemap: true,
    }),
    esbuild.build({
      entryPoints: [path.join(root, 'src/extension/overlay.ts')],
      outfile: path.join(extDistDir, 'overlay.js'),
      platform: 'browser',
      format: 'iife',
      bundle: true,
      target: 'chrome120',
    }),
    esbuild.build({
      entryPoints: [path.join(root, 'src/extension/popup/popup.ts')],
      outfile: path.join(extDistDir, 'popup/popup.js'),
      platform: 'browser',
      format: 'esm',
      bundle: true,
      target: 'chrome120',
    }),
  ]);

  await fs.copyFile(
    path.join(root, 'src/extension/manifest.json'),
    path.join(extDistDir, 'manifest.json'),
  );
  await fs.copyFile(
    path.join(root, 'src/extension/popup/index.html'),
    path.join(extDistDir, 'popup/index.html'),
  );

  for (const size of [16, 48, 128]) {
    await fs.writeFile(
      path.join(extDistDir, `icons/icon${size}.png`),
      createSolidIconPng(size),
    );
  }

  await fs.chmod(path.join(distDir, 'server/index.js'), 0o755).catch(() => {});
  await fs.chmod(path.join(distDir, 'server/daemon.js'), 0o755).catch(() => {});

  console.log('Build complete:', distDir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
