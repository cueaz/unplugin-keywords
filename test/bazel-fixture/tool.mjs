import ts from 'typescript6';
import { runBazel } from './bazel/runner.mjs';

await runBazel(ts, process.argv.slice(2));
