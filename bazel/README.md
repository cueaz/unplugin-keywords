# Bazel integration

Use the `unplugin-keywords-bazel.tar.gz` asset from a GitHub release. It includes the Bazel rules, compiled action tools, bundler adapters, and the pinned npm dependency graph. Use the matching `.integrity` asset for the integrity value.

```starlark
bazel_dep(name = "unplugin_keywords", version = "<version>")
archive_override(
    module_name = "unplugin_keywords",
    urls = ["https://github.com/cueaz/unplugin-keywords/releases/download/v<version>/unplugin-keywords-bazel.tar.gz"],
    integrity = "sha256-<value>",
)
```

The module supplies its own action tools. It shares the TypeScript repository selected by the root workspace's `rules_ts` extension, including a selection made with `version_from`. With the module default, `rules_ts` reads the TypeScript version from the release lockfile. The config action and the compile both use that package. A custom `tsc` executable takes an explicit `typescript` package directory and a matching validator if validation is enabled.

The default release configuration uses TypeScript 7.0.2. The Bazel integration also tests a consumer-selected TypeScript 6.0.3. Native TypeScript releases require a `rules_ts` version that links their platform packages.

## TypeScript targets

Use `keyword_ts_project` for targets that import keyword modules or expose them through their declarations. Its default config is the package's `tsconfig.json`.

```starlark
load("@unplugin_keywords//bazel:defs.bzl", "keyword_ts_project")

keyword_ts_project(
    name = "ui",
    srcs = ["index.ts"],
    deps = ["//core:core"],
    visibility = ["//visibility:public"],
)
```

List each target's own sources in `srcs` and declare dependencies through `deps`. Keyword-aware dependencies carry their public keyword metadata through ordinary `ts_project` or `js_library` targets on those dependency paths. The macro preserves the base config's TypeScript aliases and adds the three keyword aliases for the current target. The `tsconfig` parameter takes a file label or a `ts_config` target. Use `ts_config` to supply an inheritance chain to the sandbox.

Use Bazel `deps` for dependencies between keyword-aware projects. TypeScript project references to ordinary composite targets are preserved. A TypeScript reference resolves declarations with the referenced project's own compiler options, so a referenced config must provide its own module resolution.

Use `bazel build :ui_types` to build the validated declarations. The wrapper also exposes the separate `_typecheck` outputs and tests when `rules_ts` generates them.

Each TypeScript target extracts keywords from its own declared sources and merges those with the public manifests reachable through `deps`. The manifest is extracted from the producer's emitted declarations. A flattened placeholder fails validation on the producer and its declaration output target. Annotate computed keys at the public type boundary.

The default `tsc` transpiler checks types during compilation and emits declarations. Use `declaration = False` for a target whose compiler settings and consumers allow it. Persistent compiler workers are off by default. With `isolated_typecheck = True`, explicitly build the `_typecheck` target or run the generated typecheck test.

## Application bundles

`keyword_ts_project` emits JavaScript with its keyword imports intact. A final bundler action runs the keyword adapter over the application's module graph, including its libraries, and writes the deployable bundle. The example below runs Rollup through `rules_js`.

Add Rollup to the root `package.json` and update `pnpm-lock.yaml`. Use the consumer's existing npm repository if it already has one. For a new npm repository, add `node_modules` to `.bazelignore` and set the lifecycle hook policy in `pnpm-workspace.yaml`.

```yaml
allowBuilds: {}
```

Add the npm repository to `MODULE.bazel` alongside the `unplugin_keywords` dependency.

```starlark
bazel_dep(name = "aspect_rules_js", version = "3.5.1")

npm = use_extension("@aspect_rules_js//npm:extensions.bzl", "npm")
npm.npm_translate_lock(
    name = "npm",
    data = ["//:pnpm-workspace.yaml"],
    pnpm_lock = "//:pnpm-lock.yaml",
    run_lifecycle_hooks = False,
    verify_node_modules_ignored = "//:.bazelignore",
)
use_repo(npm, "npm")
```

Define the bundler tool in the root `BUILD.bazel`. The consumer's npm repository supplies Rollup and its platform packages. `npm_link_unplugin_keywords()` supplies the adapter from the Bazel release module.

```starlark
load("@aspect_rules_js//js:defs.bzl", "js_binary")
load("@npm//:defs.bzl", "npm_link_all_packages")
load("@unplugin_keywords//bazel:npm.bzl", "npm_link_unplugin_keywords")

npm_link_all_packages(name = "node_modules")
npm_link_unplugin_keywords()

js_binary(
    name = "bundle_tool",
    data = [
        ":node_modules/rollup",
        ":node_modules/unplugin-keywords",
    ],
    entry_point = "bundle.mjs",
    visibility = ["//app:__pkg__"],
)
```

In `bundle.mjs`, register the adapter in Rollup's `plugins` list. Keep keyword imports within the application bundle so the adapter can resolve them.

```js
import { resolve } from 'node:path';
import { rollup } from 'rollup';
import keywords from 'unplugin-keywords/rollup';

const [input, output] = process.argv.slice(2).map((file) => resolve(file));
const bundle = await rollup({
  input,
  plugins: [keywords({ isDev: false, secret: 'example-seed' })],
});
try {
  await bundle.write({ file: output, format: 'es' });
} finally {
  await bundle.close();
}
```

Create an entry point at `app/app.mts`.

```ts
import * as K from '~keywords';

const state = { [K.privateField]: 42 };
export const value: number = state[K.privateField];
```

Set `"module": "NodeNext"` in `app/tsconfig.json` so TypeScript emits `app.mjs`.

```json
{
  "compilerOptions": {
    "module": "NodeNext",
    "strict": true
  }
}
```

In `app/BUILD.bazel`, put the compiled entry point and its TypeScript target in the action inputs.

```starlark
load("@aspect_rules_js//js:defs.bzl", "js_run_binary")
load("@unplugin_keywords//bazel:defs.bzl", "keyword_ts_project")

keyword_ts_project(
    name = "app",
    srcs = ["app.mts"],
)

js_run_binary(
    name = "bundle",
    srcs = [
        ":app",
        ":app.mjs",
    ],
    outs = ["app.bundle.mjs"],
    args = [
        "$(execpath :app.mjs)",
        "$(execpath :app.bundle.mjs)",
    ],
    env = {"JS_BINARY__NO_CD_BINDIR": "1"},
    execution_requirements = {
        "block-network": "1",
        "no-remote": "1",
    },
    tool = "//:bundle_tool",
)
```

The action passes paths relative to Bazel's execution root with `$(execpath ...)`. `JS_BINARY__NO_CD_BINDIR` keeps the tool's working directory at that root so it can open those paths directly.

Build the final artifact with `bazel build //app:bundle`. The bundle is written to `bazel-bin/app/app.bundle.mjs`. Add application libraries to `keyword_ts_project.deps` so their emitted JavaScript is available to the action. Configure the bundler to resolve any application aliases that remain in the emitted JavaScript. Reusable libraries can ship the intermediate ESM and validated declarations with their keyword imports intact.

Rolldown and esbuild use the same Bazel target layout. Link the selected npm package and register `unplugin-keywords/rolldown` or `unplugin-keywords/esbuild` in that bundler's plugin list. The integration test builds all three bundles from the same TypeScript targets. See the [runtime target](../test/bazel-fixture/packages/runtime/BUILD.bazel) and [bundler entry point](../test/bazel-fixture/bundle.mjs).

The keyword declaration actions and the bundle action above opt out of remote execution and caching and request network isolation from the build sandbox. If the workspace enables remote TypeScript execution, that compiler action sends its declared inputs, including the generated keyword declarations, to the configured executor. Debug mode, original source content in source maps, and the explicit mapping export can carry original names.

### Export a private keyword map

Add `"app.keywords.json"` to the bundle action's `outs` and append `"$(execpath :app.keywords.json)"` to its `args`. In `bundle.mjs`, read that third argument as an absolute path and pass it to the adapter.

```js
const [input, output, mapFile] = process.argv.slice(2).map((file) => resolve(file));
const bundle = await rollup({
  input,
  plugins: [keywords({ isDev: false, secret: 'example-seed', exportMap: mapFile })],
});
```

The same action writes the bundle and `bazel-bin/app/app.keywords.json`. The JSON records the original names and their values in `local`, `public`, and `raw`. Select the JavaScript output label `//app:app.bundle.mjs` when assembling public release artifacts. Keep the map in private storage.

## Aspect telemetry

This repository replaces the Aspect telemetry extension with a local stub that emits an empty report. Bazel applies module overrides from the root workspace. To use the same policy in a consuming workspace, vendor `bazel/telemetry_disabled` from the Bazel source repository and point the root `MODULE.bazel` at it.

```starlark
local_path_override(
    module_name = "aspect_tools_telemetry",
    path = "third_party/aspect_tools_telemetry",
)
```

The repository's `.bazelrc` also sets the standard opt-out variables for repository evaluation, build actions, and tests that honor them. The stub controls Aspect ruleset telemetry. The workspace controls dependency downloads, other tools, and remote build services.
