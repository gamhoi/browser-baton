import * as esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname);
const distDir = path.join(root, 'dist');
const extDistDir = path.join(distDir, 'extension');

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
  await fs.copyFile(
    path.join(root, 'assets/logo.svg'),
    path.join(extDistDir, 'icons/logo.svg'),
  );

  for (const size of [16, 48, 128]) {
    await fs.copyFile(
      path.join(root, `src/extension/icons/icon${size}.png`),
      path.join(extDistDir, `icons/icon${size}.png`),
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
