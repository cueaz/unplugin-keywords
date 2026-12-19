# Bazel integration

Use the `unplugin-keywords-bazel.tar.gz` asset from a GitHub release. It includes the Bazel rules, compiled action tools, bundler adapters, and the pinned npm dependency graph. Copy the first field from the matching `.sha256` file into `sha256` below.

Select a [supported Node.js version](../README.md#integration) for the Bazel Node toolchain.

```starlark
bazel_dep(name = "unplugin_keywords", version = "<version>")
archive_override(
    module_name = "unplugin_keywords",
    urls = ["https://github.com/cueaz/unplugin-keywords/releases/download/v<version>/unplugin-keywords-bazel.tar.gz"],
    sha256 = "<hex checksum>",
)
```

The module supplies its own action tools. It uses the TypeScript version selected by the root workspace's `rules_ts` extension, including a selection made with `version_from`. With the module default, the release lockfile supplies the compiler and its platform packages. The config action, validator, and compile use the same TypeScript version. A custom `tsc` executable takes an explicit `typescript` package directory and a matching validator if validation is enabled.

The Bazel integration requires TypeScript 7.1 or later. A workspace selecting a different version from the release lockfile needs a `rules_ts` release that includes that compiler and its platform packages.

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

List each target's own sources in `srcs` and declare dependencies through `deps`. An ordinary `ts_project` or `js_library` can forward public keyword metadata to a downstream keyword-aware target. A project that type-checks declarations importing `~keywords` also needs keyword aliases in its own configuration, even when its source only re-exports a dependency. The macro preserves the base config's TypeScript aliases and adds the three keyword aliases for the current target. The `tsconfig` parameter takes a file label or a `ts_config` target. Use `ts_config` to supply an inheritance chain to the sandbox.

For a published library with `"keywordified": true`, add its `rules_js` link to the importing target's `deps`, for example `"//:node_modules/@scope/library"`. Marked packages contribute keys from their published TypeScript declarations, including those of marked transitive dependencies. Bazel automatically reuses keyword discovery for shared npm links, so each target can declare just its own direct dependencies. If an existing `js_library` wraps the package, forward the link through its `deps`. A filegroup of declaration files alone loses the npm links needed to resolve imports.

Use Bazel `deps` for dependencies between keyword-aware projects. TypeScript project references to ordinary composite targets are preserved. A TypeScript reference resolves declarations with the referenced project's own compiler options, so a referenced config must provide its own module resolution.

To share the module's compiler with an ordinary `ts_project`, set `tsc = "@unplugin_keywords//:keyword_tsc"`, `validator = "@unplugin_keywords//:keyword_validator"`, and `supports_workers = 0`. This also lets ordinary targets use the lockfile compiler before `rules_ts` mirrors that version.

Use `bazel build :ui_types` to build the validated declarations. The wrapper also exposes the separate `_typecheck` outputs and tests when `rules_ts` generates them.

If Bazel rejects a flattened keyword in an emitted declaration, [annotate the exported type](../README.md#library-integration).

The default `tsc` transpiler checks types during compilation and emits declarations. Use `declaration = False` for a target whose compiler settings and consumers allow it. Enabling persistent execution requires a compatible custom `tsc_worker`. With `isolated_typecheck = True`, enable `isolatedDeclarations` in your tsconfig and build the `_typecheck` target or run the generated typecheck test. Exported computed keys need explicit declarations such as `{ readonly [K.HTML]: 1 }` in this mode.

## Editor support

Select the applications or libraries you edit together in the root `BUILD.bazel`. One target covers their first-party sources, including transitive libraries.

```starlark
load("@unplugin_keywords//bazel:defs.bzl", "keyword_ide")

keyword_ide(
    name = "editor",
    deps = ["//ui:ui"],
)
```

Run the editor target once to generate the declarations and `.keywords/ide/editor/paths.json`. Keep it running to refresh declarations on save. Ignore `.keywords/` in version control.

```sh
bazel run --norun_validations //:editor -- --watch
```

In the root `tsconfig.json` used by your editor, extend the generated file. For a target in a subpackage such as `//ui:editor`, use `./.keywords/ide/ui/editor/paths.json`. Keep the configuration used by Bazel separate so builds work on a clean checkout.

```json
{
  "extends": "./.keywords/ide/editor/paths.json"
}
```

If you already extend a shared config, use `"extends": ["./tsconfig.base.json", "./.keywords/ide/editor/paths.json"]`.

**Already using `paths`?** TypeScript replaces the entire `paths` object when extending a config. If you define or inherit other aliases, skip the generated `extends` entry and add these mappings alongside your existing aliases in the editor config.

```json
{
  "compilerOptions": {
    "paths": {
      "~keywords": ["./.keywords/ide/editor/index.d.ts"],
      "~keywords/public": ["./.keywords/ide/editor/public.d.ts"],
      "~keywords/raw": ["./.keywords/ide/editor/raw.d.ts"]
    }
  }
}
```

Use `--norun_validations` only for this editor command so type errors in a dependency cannot block startup. Omit `-- --watch` for a single refresh. Saving an existing source updates declarations without another Bazel invocation. Restart the command when the set of Bazel inputs changes. On Linux, keep `.keywords/ide` in your editor’s file watch scope so it can notify the TypeScript language server.

The editor sees keys from all selected sources, including implementation details. Bazel checks each target against its own inputs and dependencies. Avoid generating a workspace-wide `node_modules/~keywords` in the same checkout because it can mask undeclared dependencies. The editor includes keys from marked npm declarations. Restart the command after changing locked dependencies. Your editor still needs its usual package installation to resolve library imports.

## Application bundles

`keyword_ts_project` emits JavaScript with its keyword imports intact. A final bundler action runs the keyword adapter over the application's module graph, including its libraries, and writes the deployable bundle. The example below runs Rollup through `rules_js`.

Add Rollup to the root `package.json` and update `pnpm-lock.yaml`. Use your existing npm repository if you have one. For a new npm repository, set the lifecycle hook policy in `pnpm-workspace.yaml`.

```yaml
allowBuilds: {}
```

Ignore local npm installations in the root `REPO.bazel`.

```starlark
ignore_directories(["**/node_modules"])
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
    entry_point = "bundle.mts",
    visibility = ["//app:__pkg__"],
)
```

In `bundle.mts`, register the adapter in Rollup's `plugins` list. Keep keyword imports within the application bundle so the adapter can resolve them.

```ts
import { resolve } from 'node:path';
import { rollup } from 'rollup';
import keywords from 'unplugin-keywords/rollup';

const [input, output] = process.argv.slice(2).map((file) => resolve(file));
if (!input || !output) throw new Error('Expected the bundle input and output paths.');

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

Set `"module": "NodeNext"` in `app/tsconfig.json` for Node-style module resolution. TypeScript emits `app.mts` as `app.mjs`.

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
    tool = "//:bundle_tool",
)
```

The action passes paths relative to Bazel's execution root with `$(execpath ...)`. `JS_BINARY__NO_CD_BINDIR` keeps the tool's working directory at that root so it can open those paths directly.

Build the final artifact with `bazel build //app:bundle`. The bundle is written to `bazel-bin/app/app.bundle.mjs`. Add application libraries to `keyword_ts_project.deps` so their emitted JavaScript is available to the action. Bundle dependencies that still import `~keywords`. For Rollup, configure a package resolver and include it in the bundler tool’s data. Configure the bundler to resolve any application aliases that remain in the emitted JavaScript. For unminified releases with Rolldown 1.3, set `experimental: { attachDebugInfo: 'none' }` in the bundler input options to omit module paths from generated comments.

Reusable libraries can ship the intermediate ESM and validated declarations with their keyword imports intact.

`keyword_ts_project` owns declaration generation. When run through `rules_js`, the keyword plugin in the bundler uses the JavaScript graph directly and leaves declaration generation to the TypeScript targets.

Rolldown uses the same Bazel target layout as Rollup. Link Rolldown and register `unplugin-keywords/rolldown` in its plugin list. See the [runtime target](../test/bazel-fixture/packages/runtime/BUILD.bazel) and [bundler entry point](../test/bazel-fixture/bundle.mts).

Webpack and Rspack give the optimizer the final local keys. Rollup and Rolldown finalize them during rendering and can remove unreferenced, hash-named ESM chunks when finalized `K` values make their imports provably unreachable. Computed imports, custom import renderers, and references in other output files can keep chunks in the bundle.

### Export a private keyword map

Add `"app.keywords.json"` to the bundle action's `outs` and append `"$(execpath :app.keywords.json)"` to its `args`. In `bundle.mts`, resolve that third argument and pass it to the adapter.

```ts
const [input, output, mapFile] = process.argv.slice(2).map((file) => resolve(file));
if (!input || !output || !mapFile) throw new Error('Expected the bundle input, output, and map paths.');

const bundle = await rollup({
  input,
  plugins: [keywords({ isDev: false, secret: 'example-seed', exportMap: mapFile })],
});
```

The same action writes the bundle and `bazel-bin/app/app.keywords.json`. The JSON records the original names and their values in `local`, `public`, and `raw`. Select the JavaScript output label `//app:app.bundle.mjs` when assembling public release artifacts. Keep the map in private storage.

## Aspect telemetry

This repository replaces the Aspect telemetry extension with a local stub that emits an empty report. To use the same policy, copy [`bazel/telemetry_disabled`](./telemetry_disabled) from this source repository to `third_party/aspect_tools_telemetry` in your workspace and add the override to your root `MODULE.bazel`.

```starlark
local_path_override(
    module_name = "aspect_tools_telemetry",
    path = "third_party/aspect_tools_telemetry",
)
```

The repository's `.bazelrc` also sets the standard opt-out variables for repository evaluation, build actions, and tests that honor them. The stub controls Aspect ruleset telemetry. The workspace controls dependency downloads, other tools, and remote build services.
