# Bazel integration

Use `keyword_ts_project` for TypeScript targets that import keyword modules or whose published declarations reference them. Register the CLI tool and your usual TypeScript configuration once in the workspace. A workspace macro can supply both labels.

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

Use `bazel build :ui_types` to build the validated declarations. The wrapper also exposes the separate `_typecheck` outputs and tests when `rules_ts` generates them. Existing `keyword_ts_library` calls continue to work.

Create `//tools:keywords` as a `rules_js` `js_binary` with the linked `unplugin-keywords` package and a `typescript6` npm alias for `typescript@6` in its `data`. The configuration reader uses the classic TypeScript JavaScript API. The `ts_project` compiler is selected separately by `rules_ts`.

```js
import ts from 'typescript6';
import { runBazel } from 'unplugin-keywords/bazel/runner';

await runBazel(ts, process.argv.slice(2));
```

Each TypeScript target extracts keywords from its own declared sources and merges those with the public manifests reachable through `deps`. The manifest is extracted from the producer's emitted declarations. A flattened placeholder fails validation on the producer and its declaration output target. Annotate computed keys at the public type boundary.

The keyword actions opt out of remote execution and caching and request network isolation from the build sandbox. If the workspace enables remote TypeScript execution, that compiler action sends its declared inputs, including the generated keyword declarations, to the configured executor. Bazel type generation takes no seed. The application bundler allocates runtime tokens when it loads virtual modules.

## Aspect telemetry

This repository replaces the Aspect telemetry extension with a local stub that emits an empty report. Bazel applies module overrides from the root workspace. To use the same policy in a consuming workspace, vendor the `bazel/telemetry_disabled` directory from this package and point the root `MODULE.bazel` at it.

```starlark
local_path_override(
    module_name = "aspect_tools_telemetry",
    path = "third_party/aspect_tools_telemetry",
)
```

The repository's `.bazelrc` also sets the standard opt-out variables for repository evaluation, build actions, and tests that honor them. The stub controls Aspect ruleset telemetry. The workspace controls dependency downloads, other tools, and remote build services.
