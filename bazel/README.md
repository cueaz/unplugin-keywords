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

Link the module's adapters in the Bazel package that defines your bundler tool.

```starlark
load("@unplugin_keywords//bazel:npm.bzl", "npm_link_unplugin_keywords")

npm_link_unplugin_keywords()
```

Add `:node_modules/unplugin-keywords` and the selected bundler to the tool's `js_binary.data`. The tool imports the same `unplugin-keywords/rollup`, `unplugin-keywords/rolldown`, or `unplugin-keywords/esbuild` entry point used outside Bazel. The module excludes optional npm dependencies from its own repository, including `unplugin`'s bundler peers. The consumer's npm repository supplies the chosen bundler and its platform-specific dependencies.

Use the application `keyword_ts_project` as an input to a `js_run_binary` action that declares the final bundle as its output. Building the bundle target runs its TypeScript dependencies first. See the [runtime target](../test/bazel-fixture/packages/runtime/BUILD.bazel) and [bundler entry point](../test/bazel-fixture/bundle.mjs) for the tested setup.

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
