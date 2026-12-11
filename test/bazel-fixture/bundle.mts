import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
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
if (
  !input ||
  !esbuildFile ||
  !esbuildMap ||
  !rolldownFile ||
  !rolldownMap ||
  !rollupFile ||
  !rollupMap
) {
  throw new Error(
    'Expected the entry point and bundle and map paths for each adapter.',
  );
}
const options = { isDev: false, secret: 'bazel-fixture-seed' };

const { outputFiles } = await build({
  entryPoints: [input],
  bundle: true,
  format: 'esm',
  outfile: esbuildFile,
  write: false,
  plugins: [esbuildKeywords({ ...options, exportMap: esbuildMap })],
});
await Promise.all(
  outputFiles.map(({ path, contents }) => writeFile(path, contents)),
);

const writeBundle = async (
  bundle: Awaited<ReturnType<typeof rolldown | typeof rollup>>,
  file: string,
) => {
  try {
    await bundle.write({ format: 'es', file });
  } finally {
    await bundle.close();
  }
};

await writeBundle(
  await rolldown({
    input,
    plugins: [rolldownKeywords({ ...options, exportMap: rolldownMap })],
  }),
  rolldownFile,
);
await writeBundle(
  await rollup({
    input,
    plugins: [rollupKeywords({ ...options, exportMap: rollupMap })],
  }),
  rollupFile,
);

if (existsSync('node_modules/~keywords')) {
  throw new Error('The bundle action wrote an undeclared declaration package.');
}
