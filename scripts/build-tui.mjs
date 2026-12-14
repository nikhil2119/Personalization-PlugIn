import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformAsync } from '@babel/core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcPath = path.join(root, 'src', 'tui.tsx');
const outPath = path.join(root, 'dist', 'tui.js');

const source = await readFile(srcPath, 'utf8');
const result = await transformAsync(source, {
  filename: srcPath,
  configFile: false,
  babelrc: false,
  presets: [
    ['babel-preset-solid', { moduleName: '@opentui/solid', generate: 'universal' }],
    ['@babel/preset-typescript', { isTSX: true, allExtensions: true }],
  ],
});

if (!result?.code) {
  throw new Error('Failed to compile src/tui.tsx');
}

await mkdir(path.dirname(outPath), { recursive: true });
await writeFile(outPath, result.code, 'utf8');
