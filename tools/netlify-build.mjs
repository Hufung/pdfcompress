/* Netlify build step for CASCADE Studio.
 *
 * Netlify publishes `base` (the repo root), so anything left in the checkout
 * would become public. This script writes the deployable site into `dist/` and
 * fails loudly if a required file is missing, using the same file list as the
 * GitHub Pages workflow so the two hosts never drift apart.
 */
import { cp, mkdir, rm, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const out = 'dist';
const files = ['index.html', 'style.css', 'js', 'assets'];
const required = [
  'index.html',
  'js/cascade.js',
  'js/edit.js',
  'js/app.js',
  'js/pdftext.js',
  'js/pdfwrite.js',
  'js/convert.js',
  'assets/NotoSansSC-subset.ttf',
];

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

for (const f of files) {
  if (!existsSync(f)) throw new Error(`missing publish input: ${f}`);
  await cp(f, `${out}/${f}`, { recursive: true });
}

for (const f of required) {
  const s = await stat(`${out}/${f}`).catch(() => null);
  if (!s || s.size === 0) throw new Error(`publish output is missing or empty: ${f}`);
}

// Guard against publishing repo-only material.
const banned = ['tests', '.agents', '.github', '.git', 'netlify.toml', 'tools'];
const leaked = banned.filter((b) => existsSync(`${out}/${b}`));
if (leaked.length) throw new Error(`refusing to publish repo-only paths: ${leaked.join(', ')}`);

const js = await readFile(`${out}/js/app.js`, 'utf8');
if (!js.includes("from './convert.js'")) throw new Error('app.js does not import the convert engine');

console.log(`CASCADE: prepared ${out}/ (${files.join(', ')}) — font ${(await stat(`${out}/assets/NotoSansSC-subset.ttf`)).size} bytes`);
