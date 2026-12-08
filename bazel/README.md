# Bazel integration

Bazel loads `keyword_ts_project` from the source repository. Pin a release commit with `git_override`, or use `archive_override` with the source archive and its integrity hash. The npm package supplies the action runner and bundler plugins. Use the npm release that corresponds to the source revision.

```starlark
bazel_dep(name = "unplugin_keywords")
git_override(
    module_name = "unplugin_keywords",
    remote = "https://github.com/cueaz/unplugin-keywords.git",
    commit = "<release commit>",
)
```

Install `unplugin-keywords` in the workspace's npm dependencies and link it with `npm_translate_lock` and `npm_link_all_packages()`. Create one `js_binary` for type generation with the linked package and the TypeScript config reader as its `data`. The TypeScript 7.1 entry point uses its synchronous API and filesystem callbacks.

```js
import { serverFS } from 'typescript/fs';
import { API } from 'typescript/sync';
import { runBazel } from 'unplugin-keywords/bazel/runner';

await runBazel({ API, serverFS }, process.argv.slice(2));
```

With TypeScript 6, pass the classic `typescript` default export to `runBazel`. In a workspace that uses TypeScript 7.0, an npm alias such as `typescript6` can supply the classic API. The compiler that runs `ts_project` is selected separately by the `rules_ts` extension. The [integration fixture](../test/bazel-fixture/BUILD.bazel) pairs the TypeScript 7.1 RC reader with the stable 7.0 compiler.

## TypeScript targets

Use `keyword_ts_project` for targets that import keyword modules or expose them through their declarations. A workspace macro can supply the shared tool and configuration.

```starlark
load("@unplugin_keywords//bazel:defs.bzl", "keyword_ts_project")

def ts_library(tsconfig = "//config:tsconfig", **kwargs):
    keyword_ts_project(
        tool = "//tools:keywords",
        tsconfig = tsconfig,
        **kwargs
    )
```

```starlark
load("//tools:typescript.bzl", "ts_library")

ts_library(
    name = "ui",
    srcs = ["index.ts"],
    deps = ["//core:core"],
    visibility = ["//visibility:public"],
)
```

List each target's own sources in `srcs` and declare dependencies through `deps`. Keyword-aware dependencies carry their public keyword metadata through ordinary `ts_project` or `js_library` targets on those dependency paths. The macro preserves the base config's TypeScript aliases and adds the three keyword aliases for the current target. Pass a `ts_config` target when multiple configuration files must be supplied to the sandbox.

Use Bazel `deps` for dependencies between keyword-aware projects. TypeScript project references to ordinary composite targets are preserved. A TypeScript reference resolves declarations with the referenced project's own compiler options, so a referenced config must provide its own module resolution.

Use `bazel build :ui_types` to build the validated declarations. The wrapper also exposes the separate `_typecheck` outputs and tests when `rules_ts` generates them.

Each TypeScript target extracts keywords from its own declared sources and merges those with the public manifests reachable through `deps`. The manifest is extracted from the producer's emitted declarations. A flattened placeholder fails validation on the producer and its declaration output target. Annotate computed keys at the public type boundary.

The default `tsc` transpiler checks types during compilation. With `isolated_typecheck = True`, explicitly build the `_typecheck` target or run the generated typecheck test.

## Application bundles

Use a workspace bundling action such as `js_run_binary` with the application `keyword_ts_project` as an input. The action declares the final bundle as its output. Its `js_binary` imports the selected bundler and the matching `unplugin-keywords/rollup`, `unplugin-keywords/rolldown`, or `unplugin-keywords/esbuild` adapter. Building the bundle target runs its TypeScript dependencies first. See the [runtime target](../test/bazel-fixture/packages/runtime/BUILD.bazel) and [bundler entry point](../test/bazel-fixture/bundle.mjs) for the tested setup.

Emit ESM for the bundler to consume, for example by using `.mts` with `NodeNext`. The bundler can select its final output format independently. Configure a bundler resolver for any application aliases that remain in emitted JavaScript. Reusable libraries can ship the intermediate ESM and validated declarations with their keyword imports intact.

The keyword actions opt out of remote execution and caching and request network isolation from the build sandbox. If the workspace enables remote TypeScript execution, that compiler action sends its declared inputs, including the generated keyword declarations, to the configured executor. The application bundler allocates runtime tokens when it loads virtual modules. Debug mode, original source content in source maps, and the explicit mapping export can carry original names.

## Aspect telemetry

This repository replaces the Aspect telemetry extension with a local stub that emits an empty report. Bazel applies module overrides from the root workspace. To use the same policy in a consuming workspace, vendor `bazel/telemetry_disabled` from the Bazel source repository and point the root `MODULE.bazel` at it.

```starlark
local_path_override(
    module_name = "aspect_tools_telemetry",
    path = "third_party/aspect_tools_telemetry",
)
```

The repository's `.bazelrc` also sets the standard opt-out variables for repository evaluation, build actions, and tests that honor them. The stub controls Aspect ruleset telemetry. The workspace controls dependency downloads, other tools, and remote build services.
