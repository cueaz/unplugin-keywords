# Engineering guide for unplugin-keywords

This plugin turns explicitly imported strings into compact keys. A key may be
written in one package, read in another, and appear in a published TypeScript
declaration. Follow all three uses before changing how a key is represented.

Start with the [consumer examples](README.md), then find the closest test for
the behavior you intend to change. Paths below are relative to the repository
root. Internal filenames refer to [src/internal](src/internal/) unless qualified.

## First run

Use the Node version in `.node-version` and the pnpm version pinned by
`packageManager` in `package.json`.
Run these commands from the root. Use `--ignore-pnpmfile` when updating the
lockfile too: `.pnpmfile.mjs` is only for packing. Do not disable it for pack or
publish.

```sh
pnpm ci --ignore-pnpmfile
pnpm run check
pnpm run test
```

`precheck` builds the package and generates demo declarations. The check itself
runs TypeScript and Biome. Rebuild after editing source if a test loads the
built package, CLI, or a packed archive. A passing source-level test can coexist
with a stale `dist/`.

For integration work, install the separate compiler workspace and Chromium.
Put Bun from `.bun-version` and `bazelisk` on PATH. Bazelisk reads `.bazelversion`.
See [CI](.github/workflows/check.yaml) for Linux browser dependencies and the
exact tool versions used for release checks.

```sh
pnpm --dir test/native-compilers ci
pnpm --dir test/native-compilers exec playwright-core install chromium
node tools/check.ts versions
pnpm run test:integration
```

To narrow a failure, pass a test file to the corresponding package script,
for example `pnpm run test test/internal/transform.test.ts`. Check the project
selection in [vitest.config.ts](vitest.config.ts) before adding a new test file.

## Follow a keyword through the system

| Question | Start here | Evidence |
| --- | --- | --- |
| Which API does a consumer load? | `package.json` exports, `src/index.ts`, individual adapters in `src/` | `test/internal/plugin.test.ts` |
| Does this expression refer to a keyword? | `modules.ts`, `analyze.ts`, `transform.ts` | `test/internal/transform.test.ts` |
| Which names can coexist on one object? | `object-properties.ts`, `forwarded-properties.ts`, `graph.ts` | `test/internal/allocation.test.ts`, `test/internal/object-properties.test.ts` |
| When does a name acquire a value? | `build-allocations.ts`, `allocation.ts`, `hash.ts`, host-specific hooks below | `test/internal/allocation.test.ts` |
| Why did a cached module transform again? | `watch-analysis.ts`, `virtual-keywords.ts` | `test/internal/watch-analysis.test.ts`, `test/internal/rollup-plugin.test.ts` |
| What reaches the user? | `output-lifecycle.ts`, `output-guards.ts`, `typegen.ts` | `test/internal/deployment.test.ts`, `test/native-compilers/` |
| How are packages and editor inputs found? | `cli.ts`, `discovery.ts`, `workspace-watch.ts`, `src/internal/bazel/` | `test/internal/editor.test.ts`, `test/bazel.test.ts` |

### Preserve the contract at each boundary

- **Local (`K`)**. Writers and readers in the same allocation scope must agree,
  including across bundled libraries. Keep keys short. A worker, SSR build, or
  separately deployed application can have a different dictionary. Never use a
  local token as a durable wire or storage format.
- **Public (`PK`)**. Independent producers and consumers need the same name,
  secret, mode, and derivation. Treat changes to encoding, length, normalization,
  or reservation rules as a protocol review. Test known values across independent
  builds. A build can only diagnose collisions among inputs it sees.
- **Raw (`RK`)**. Preserve the literal and reserve it across the build. Local
  allocation must skip reserved strings. Report conflicting public tokens
  instead of silently changing a shared identifier.
- **Fixed properties**. Track which keys can meet on the same object. Test a
  real collision and a similar-looking pair on unrelated objects. Include
  spreads, nested values, forwarded bindings, and separate static and instance
  members. Later writes and unknown runtime keys need explicit handling by users.
- **Development**. Preserve readable debugging and collision checks. Compare
  success, diagnostics, and runtime behavior for equivalent loaded graphs.
  A lazy route cannot be checked before it loads. A debug suffix must never
  hide a conflict that would break production.

Resolve lexical bindings. A variable named `K` may be unrelated to the import.
Exercise shadowing, aliases, re-exports, string-named imports, computed keys,
JSX, and type-only references where relevant. Preserve evaluation order, side
effects, source locations, and type/value distinctions. Diagnose unsupported
keyword uses at the source rather than emitting plausible but incorrect code.

### Let the host own module discovery

During bundling, consume the graph the host actually loads. Do not walk the
workspace, replay module resolution, or run a preliminary build to assign keys.
Test aliases, virtual modules, and nested dependencies through the host.
The standalone CLI has a different job and may discover files outside a bundle.
For example, a clean checkout can need declarations before a bundler runs.
Keep `keywords --watch` incremental after initial discovery. A save should
not trigger a workspace scan or another bundler invocation.

Keep shared semantics in the analysis and allocation layers. Put lifecycle
differences in adapters. Before adding a graph, cache, watcher, or hook, identify
the missing host capability and the smallest piece of state needed to bridge it.

| Host | Where to look | What to verify |
| --- | --- | --- |
| Rollup and Rolldown | `build-plugin.ts`, `late-keywords.ts`, `chunk-pruning.ts` | Late substitution can miss earlier tree shaking. Check dynamic imports, reachable side effects, shared chunks, hashes, and multiple outputs on both hosts. |
| Vite build | `src/vite.ts`, `vite-output.ts`, `vite-worker-output.ts` | Check client, SSR, and worker boundaries. Load the result with manifests, CSS splitting, and preload references enabled. |
| Vite development | `vite-keywords.ts`, `vite-development-id.ts` | Preserve live bindings or reload coherently. Exercise HMR, reconnect, stale tabs, server restart, and independent servers in a browser. |
| Webpack and Rspack | `native-keywords.ts`, `virtual-keywords.ts` | Follow compiler connections. Test cache hits, detached and returning modules, child compilations, and unrelated resource handlers on both compilers. |
| Bun | `src/bun.ts`, `bun-keywords.ts` | Exercise JS, type-preserving output, and direct AOT. Check type-only dependencies, plugin ordering, executable behavior, and artifact contents. |

The current production paths use counter allocation for Rollup-family outputs
and Bun, and prefix allocation for Webpack and Rspack. Compare behavior across
hosts. Test deterministic assignment within the same host by reversing module
load delays. Do not require unrelated hosts to emit identical local strings.

For mutable state, document the owner, invalidation event, and disposal point
where they are non-obvious. Test cold build → edit → remove the last reference
→ reintroduce it → fail → recover. Compare each result with a clean build of
the same inputs. Check that a failed build cannot publish a fresh-looking map
or poison another compilation.

## Declarations, libraries, and Bazel

A generated declaration describes a symbolic key before the final application
has a dictionary. Keep the generated package resolvable from real importing
files. Ambient declarations can mask a broken package boundary in producer tests.

- Publish keywordified libraries with imports intact in JS and declarations.
  Exercise a packed transitive dependency carrying `"keywordified": true`.
  Verify both type resolution and the final application bundle.
- TypeScript can flatten an inferred computed property into a placeholder
  literal even with `as const`. Test inferred and explicitly annotated exports,
  inspect emitted declarations, run the CLI's `--check`, and compile a consumer.
- For editor changes, keep a language server open through save, rename, and
  deletion. Observe completions and diagnostics. File timestamps alone prove
  little. For components, test the compiler output and actual hydration or HMR
  in addition to extraction. Loading project compilers requires a trusted workspace.
- For publication changes, follow `declaration-inventory.ts`,
  `declaration-publication.ts`, and `snapshot-retention.ts`. Exercise concurrent
  writers, interruption, restart, stale readers, and disk growth. Only remove
  files the generator can establish it owns.

Read the [Bazel guide](bazel/README.md) and `bazel/defs.bzl` together.
`keyword_ts_project` supplies target-local declarations. The final bundler
assigns runtime keys. The editor target serves a separate source-tree workflow.

Keep action inputs, tools, and outputs explicit. Preserve direct dependencies,
visibility, sandboxing, and remote cache correctness. Avoid ambient workspace
reads and source-tree writes from build actions. Test through the external
consumer in `test/bazel.test.ts`. Change a shared transitive package as well as
a leaf source and inspect which actions rerun. Verify remote cache reuse and
remote execution separately when making claims about either.

## Security and artifact review

Obfuscation provides no confidentiality guarantee. Distinguish trusted build
inputs from the artifacts actually served to users.

- Use unique synthetic names and secrets. Inspect unminified and minified JS,
  executable bytes, filenames, virtual IDs, diagnostics, and maps separately.
  Check for original names, seed material, plugin-identifying strings, and
  local paths. Account for deliberate raw literals and development output.
- Keep private maps and source-bearing maps out of public assets. Exercise
  output aliases, symlinks, path traversal, existing files, and failed writes.
  Verify unrelated files survive. Test malformed virtual requests and requests
  from another session without exposing sensitive input in diagnostics.
- Keep credentials out of fixtures, logs, and examples. Use repository-relative
  paths and temporary test roots. Inspect the actual package contents before
  changing exports, packing hooks, or release workflows.

## Choosing a fix

For a wrong key, first check whether the binding was recognized, then whether
the owning module contributed the right facts, then whether the output used
the assigned value. A correct declaration does not establish runtime correctness.
If only watch fails, compare the active graph and cached facts with a cold build
before disabling a cache. If only a packaged consumer fails, inspect the archive
and resolution from the importing file before changing the workspace config.

Prefer a fix at the first boundary where evidence diverges. Avoid new public
options for decisions the host can make. Remove superseded paths when no
released consumer needs them.

## Evidence for changes

Follow nearby TypeScript conventions and use the existing pnpm scripts. Prefer
shared typed helpers over parallel shell implementations. Validate external
inputs before narrowing their types. Use Vitest's assertions and lifecycle hooks.
Prefer an observable event or condition over a sleep. For a regression, demonstrate failure before
the fix and recovery after it. Test the negative control that a broad fix might
break. Keep lint suppressions narrow and explain the constraint.

For dependency changes, check the installed metadata and relevant lockfile.
Verify the API, errors, lifecycle, and edge cases against matching upstream
source and tests. If an exact revision is unavailable, inspect the installed
distribution and record the gap. Isolate unavoidable private API use and cover
it with a real integration test. Keep dependency versions in the appropriate
strict pnpm catalog and verify the regenerated lockfile and Renovate coverage.

### Performance

Measure against a named baseline with the same inputs, toolchain, and options.
Alternate version order in fresh processes. Separate cold builds, watch edits,
and repeated full builds. Report distributions and paired differences. Record
uncompressed JS bytes first and compression separately. Verify runtime results
so a fast stale build cannot pass.

For memory work, track process RSS and live heap over time. Repeat with output
execution outside the measured process. Verify GC controls exist in each
runtime. Include host caches, native allocations, and retained files in the
investigation. For scale tests, vary file count, references, unique keys,
targets, dependency overlap, and edit locality together. Justify new limits
with a resource bound, its failure behavior, and a representative measurement.

### Before handing off

- Review the entire diff, including generated files. Remove unrelated edits.
  Use Conventional Commits. Assess compatibility against released behavior.
- Run the affected suites. For shared pipeline changes, include the first-run
  and integration checks above, `pnpm run test:release`, `pnpm run test:demo`,
  `pnpm run build:demo`, and `node tools/check.ts demo`. For Starlark, use the
  pinned Buildifier command in CI. Report skipped checks and concrete reasons.
- Keep [README.md](README.md) focused on consumer decisions, working examples,
  and limitations. Preserve helpful links and the `K`, `PK`, `RK` conventions.
  Keep implementation rationale near the code. Update [MIGRATION.md](MIGRATION.md)
  when users must change existing projects.
- For release changes, follow [release recovery and local verification](.github/RELEASING.md).
  Without `KEYWORDS_RELEASE_DIR`, release tests use synthetic archives. For a
  promotion drill, pass the same fresh directory to integration and release
  tests in that order, as shown in the guide. Preserve the independent
  verifier, least-privilege jobs, and promotion of the
  exact tested archives. Never move a published tag or replace a conflicting asset.
