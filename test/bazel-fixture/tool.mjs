import { serverFS } from 'typescript/fs';
import { API } from 'typescript/sync';
import { runBazel } from 'unplugin-keywords/bazel/runner';

await runBazel({ API, serverFS }, process.argv.slice(2));
