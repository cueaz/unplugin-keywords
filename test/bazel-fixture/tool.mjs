import ts from 'typescript';
import { runBazel } from './bazel/runner.mjs';

await runBazel(ts, process.argv.slice(2));
