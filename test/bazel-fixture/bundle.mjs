import { resolve } from 'node:path';
import { build } from 'esbuild';
import { rolldown } from 'rolldown';
import { rollup } from 'rollup';
import esbuildKeywords from 'unplugin-keywords/esbuild';
import rolldownKeywords from 'unplugin-keywords/rolldown';
import rollupKeywords from 'unplugin-keywords/rollup';

const [
  input,
  esbuildFile,
  esbuildMap,
  rolldownFile,
  rolldownMap,
  rollupFile,
  rollupMap,
] = process.argv.slice(2).map((file) => resolve(file));
const options = { isDev: false, secret: 'bazel-fixture-seed' };

await build({
  entryPoints: [input],
  bundle: true,
  format: 'esm',
  outfile: esbuildFile,
  plugins: [esbuildKeywords({ ...options, exportMap: esbuildMap })],
});

for (const [factory, plugin, file, exportMap] of [
  [rolldown, rolldownKeywords, rolldownFile, rolldownMap],
  [rollup, rollupKeywords, rollupFile, rollupMap],
]) {
  const bundle = await factory({
    input,
    plugins: [plugin({ ...options, exportMap })],
  });
  try {
    await bundle.write({ format: 'es', file });
  } finally {
    await bundle.close();
  }
}
