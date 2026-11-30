#!/usr/bin/env node
/**
 * Builds the example's subset icon font (DraxIcons) from MaterialCommunityIcons.
 *
 * The full MaterialCommunityIcons.ttf is ~1.3 MB; the example uses a handful
 * of glyphs, so we ship only those.
 *
 * Inputs:
 *   - example/components/icons/glyphs.json (the glyph names the example uses)
 *   - @expo/vector-icons' MaterialCommunityIcons glyphmap + TTF
 * Outputs (committed, so builds never need to run this):
 *   - example/assets/fonts/DraxIcons.ttf
 *   - example/components/icons/draxIconsGlyphMap.json
 *
 * To add a glyph:
 *   1. Find its name at https://icons.expo.fyi (MaterialCommunityIcons set).
 *   2. Add the name to example/components/icons/glyphs.json.
 *   3. Run `node example/scripts/subset-icons.mjs` and commit both outputs.
 * `yarn typecheck` fails on an <Icon name="..."> that is not in the subset.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import subsetFont from 'subset-font';

const exampleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(exampleDir, 'package.json'));
const vectorIconsDir = path.dirname(require.resolve('@expo/vector-icons/package.json'));
const vendorDir = path.join(vectorIconsDir, 'build/vendor/react-native-vector-icons');

const glyphListPath = path.join(exampleDir, 'components/icons/glyphs.json');
const glyphMapOut = path.join(exampleDir, 'components/icons/draxIconsGlyphMap.json');
const fontOut = path.join(exampleDir, 'assets/fonts/DraxIcons.ttf');

const names = JSON.parse(await readFile(glyphListPath, 'utf8'));
const fullMap = JSON.parse(
  await readFile(path.join(vendorDir, 'glyphmaps/MaterialCommunityIcons.json'), 'utf8'),
);
const fullFont = await readFile(path.join(vendorDir, 'Fonts/MaterialCommunityIcons.ttf'));

const missing = names.filter((name) => !(name in fullMap));
if (missing.length) {
  console.error(`Unknown MaterialCommunityIcons glyphs: ${missing.join(', ')}`);
  process.exit(1);
}

const subsetMap = Object.fromEntries(
  [...new Set(names)].sort().map((name) => [name, fullMap[name]]),
);
const text = Object.values(subsetMap)
  .map((codepoint) => String.fromCodePoint(codepoint))
  .join('');

const subset = await subsetFont(fullFont, text, { targetFormat: 'truetype' });

await mkdir(path.dirname(fontOut), { recursive: true });
await writeFile(fontOut, subset);
await writeFile(glyphMapOut, `${JSON.stringify(subsetMap, null, 2)}\n`);

console.log(
  `DraxIcons: ${Object.keys(subsetMap).length} glyphs, ${subset.length} bytes ` +
    `(from ${fullFont.length} bytes)`,
);
