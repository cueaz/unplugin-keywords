import { resolve } from 'node:path';
import { build } from 'esbuild';
import { rolldown } from 'rolldown';
import { rollup } from 'rollup';
import esbuildKeywords from 'unplugin-keywords/esbuild';
import rolldownKeywords from 'unplugin-keywords/rolldown';
import rollupKeywords from 'unplugin-keywords/rollup';

const [input, esbuildFile, rolldownFile, rollupFile] = process.argv
  .slice(2)
  .map((file) => resolve(file));
const options = { isDev: false, secret: 'bazel-fixture-seed' };

await build({
  entryPoints: [input],
  bundle: true,
  format: 'esm',
  outfile: esbuildFile,
  plugins: [esbuildKeywords(options)],
});

for (const [factory, plugin, file] of [
  [rolldown, rolldownKeywords, rolldownFile],
  [rollup, rollupKeywords, rollupFile],
]) {
  const bundle = await factory({ input, plugins: [plugin(options)] });
  try {
    await bundle.write({ format: 'es', file });
  } finally {
    await bundle.close();
  }
}
