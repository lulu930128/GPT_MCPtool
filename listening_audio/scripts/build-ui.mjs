import { build } from 'esbuild';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isAbsolute, resolve } from 'node:path';
const root = new URL('../', import.meta.url);
const requestedDist = process.argv[2];
if (process.argv.length > 3 || (requestedDist && !isAbsolute(requestedDist))) throw new Error('BUILD_OUTPUT_ABSOLUTE_PATH_REQUIRED');
const outputRoot = requestedDist ? resolve(requestedDist, 'ui') : fileURLToPath(new URL('dist/ui/', root));
for (const name of ['question-download', 'practice']) {
  const result = await build({ entryPoints: [fileURLToPath(new URL(`ui/${name}.js`, root))],
    bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022', minify: true, legalComments: 'none' });
  const template = await readFile(new URL(`ui/${name}.html`, root), 'utf8');
  const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const html = template.replace('<!-- APP_SCRIPT -->', () => `<script>${script}</script>`);
  await mkdir(outputRoot, { recursive: true });
  await writeFile(resolve(outputRoot, `${name}.html`), html);
  console.log(`Built ${name} UI: ${Buffer.byteLength(html)} bytes`);
}
