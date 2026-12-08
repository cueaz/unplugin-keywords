# Bazel integration

Use `keyword_ts_library` wherever you would use a `ts_project` that consumes the keyword modules or a library whose public declarations reference them. Register the CLI tool and your usual TypeScript configuration once in the workspace. A workspace macro can supply both labels.

```starlark
load("@unplugin_keywords//bazel:defs.bzl", "keyword_ts_library")

def ts_library(tsconfig = "//config:tsconfig", **kwargs):
    keyword_ts_library(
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

Ordinary `deps` also accept other `rules_ts` and npm targets. Import keyword-aware libraries through the labels built with `keyword_ts_library` so their public keyword metadata travels with their declarations. The macro preserves the base config's TypeScript aliases and adds the three keyword aliases for the current target. A `ts_config` target supplies files referenced by `extends`.

Create `//tools:keywords` as a `rules_js` `js_binary` with the linked `unplugin-keywords` package and a `typescript6` npm alias for `typescript@6` in its `data`. The configuration reader uses the classic TypeScript JavaScript API. The `ts_project` compiler is selected separately by `rules_ts`.

```js
import ts from 'typescript6';
import { runBazel } from 'unplugin-keywords/bazel/runner';

await runBazel(ts, process.argv.slice(2));
```

Each TypeScript target extracts keywords from its own declared source files. It merges those with the reusable metadata extracted from its dependencies' emitted declarations. A consumer therefore receives the keys referenced in a dependency's exported types without reading the dependency's source or inheriting its private keyword inventory. A producer declaration containing a flattened placeholder fails validation. As with other `ts_project` libraries, annotate computed keys at the public type boundary.

The keyword actions use a network-blocked local sandbox and opt out of remote execution and caching. The workspace controls repository acquisition, toolchain setup, and the normal TypeScript and bundling actions. Bazel type generation takes no seed. The application bundler allocates runtime tokens when it loads virtual modules.
