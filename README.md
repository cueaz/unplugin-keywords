# unplugin-keywords

[![NPM][npm-badge]][npm-url]
[![Github CI][ci-badge]][ci-url]
[![MIT licensed][license-badge]][license-url]

[npm-badge]: https://img.shields.io/npm/v/unplugin-keywords.svg
[npm-url]: https://www.npmjs.com/package/unplugin-keywords
[ci-badge]: https://github.com/cueaz/unplugin-keywords/actions/workflows/check.yaml/badge.svg
[ci-url]: https://github.com/cueaz/unplugin-keywords/actions/workflows/check.yaml
[license-badge]: https://img.shields.io/badge/license-MIT-blue.svg
[license-url]: https://github.com/cueaz/unplugin-keywords/blob/main/LICENSE

A build plugin for structural string literal minification and obfuscation (property mangling alternative)

`unplugin-keywords` addresses a fundamental limitation in JavaScript minification: the inability to safely mangle string literals. Object keys, custom event types, and structural constants are left intact by standard minifiers, inflating bundle size and exposing internal architecture.

By explicitly importing these identifiers from a virtual module, the plugin extracts them at the AST level and maps them to short identifiers or deterministic hashes during the build process. This explicit opt-in mechanism allows bundlers to inline and obfuscate application internals without breaking semantic contracts.

## Motivation vs. Property Mangling

Traditional JavaScript minifiers rely on property mangling (e.g., Terser's `mangle.properties`) to reduce structural identifiers. `unplugin-keywords` provides a module-based alternative that addresses the structural limitations of global mangling.

- **Explicit Opt-In:**
  Traditional property mangling requires maintaining complex, global exclusion rules (e.g., [`mangle.json`](https://github.com/preactjs/signals/blob/main/mangle.json)), which are fragile and hard to scale. `unplugin-keywords` utilizes explicit imports (`import * as K from '~keywords'`). Developers clearly state which identifiers are safe to obfuscate directly in the source code.
- **Gradual Adoption:**
  Unlike global mangling flags that affect the entire codebase simultaneously, installing this plugin alters nothing by default. It allows incremental adoption on a per-file or per-module basis.
- **Cross-Boundary Consistency:**
  Standard mangled properties cannot safely cross package boundaries; a property mangled to `a` in Package A will not map to `a` in Package B. With `unplugin-keywords`, libraries ship `import * as K from '~keywords'` statements intact (via `keywordified: true`), and the consumer's bundler synchronizes the dictionary at build time. For independently built applications where bundler-level synchronization is impossible (e.g., separately deployed services), `~keywords/public` provides deterministic hashing to preserve structural contracts.
- **Universal Application:**
  Standard minifiers only mangle object keys, leaving string literal values intact. This plugin processes both keys and values uniformly (e.g., `[K.type]: K.SET_USER`). It extends obfuscation to literal types (`const mode: typeof K.extract | typeof K.transform = K.extract`) and even arbitrary static strings (`throw new Error(K['Invalid State'])`).
- **Trade-offs:**
  This explicit approach sacrifices some source code readability. Furthermore, as demonstrated in the benchmarks below, standard gzip compression handles unmodified semantic strings highly effectively. If reducing the gzipped network payload is the sole objective, the effort of adopting this plugin may not justify the minimal payload reduction.

## Visual Demo: `@preact/signals-core`

A side-by-side comparison of minified bundles:

|                                                                                                                                [Unmodified](https://github.com/cueaz/unplugin-keywords/blob/main/demo/signals/src/original.ts) (Standard Minification)                                                                                                                                |                                                                                                                                    [Keywordified](https://github.com/cueaz/unplugin-keywords/blob/main/demo/signals/src/keywordified.ts) (Literal Obfuscation)                                                                                                                                    |
| :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| <picture><source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/cueaz/unplugin-keywords/refs/heads/main/demo/signals/dist_sample/original.min.js.light.png" width="400"><img src="https://raw.githubusercontent.com/cueaz/unplugin-keywords/refs/heads/main/demo/signals/dist_sample/original.min.js.dark.png" width="400" alt="Original"></picture> | <picture><source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/cueaz/unplugin-keywords/refs/heads/main/demo/signals/dist_sample/keywordified.min.js.light.png" width="400"><img src="https://raw.githubusercontent.com/cueaz/unplugin-keywords/refs/heads/main/demo/signals/dist_sample/keywordified.min.js.dark.png" width="400" alt="Keywordified"></picture> |
|                                                                                                                                                                                6.86 kB │ gzip: 2.09 kB                                                                                                                                                                                |                                                                                                                                                                                      5.16 kB │ gzip: 2.00 kB                                                                                                                                                                                      |

> [!NOTE]
> **Baseline Metrics:** Both the "Unmodified" and "Keywordified" metrics represent standard `tsdown` minification. For comparison, the official [`@preact/signals-core@1.14.1`](https://bundlephobia.com/package/@preact/signals-core@1.14.1) release achieves a 5.4 kB Minified / 1.9 kB Gzipped footprint by employing a hand-crafted [`mangle.json`](https://github.com/preactjs/signals/blob/main/mangle.json) for manual property obfuscation.
>
> **Compression Efficiency:** While the uncompressed bundle size is reduced by 24.7%, the gzipped size is only 4.3% smaller. This demonstrates the effectiveness of standard gzip compression on unmodified code: if minimizing the gzipped network payload is the sole objective, adopting this plugin is unnecessary.

_For more information, see the [demo documentation](https://github.com/cueaz/unplugin-keywords/blob/main/demo/signals/README.md)._

## How It Works

Standard minifiers leave structural strings untouched. `unplugin-keywords` makes them optimizable by treating them as imported module bindings.

**1. Source Code (Development):**
Developers reference strings via a virtual module. The strongly recommended pattern is to use a namespace import (`import * as K`), which clearly marks keyword usage throughout the file.

```ts
import * as K from '~keywords';

const action = {
  [K.type]: K.SET_USER,
  [K.payload]: data,
};
```

**2. AST Transformation:**
During the build phase, the plugin traverses the AST, resolving bindings and statically resolving member expressions. It replaces valid identifier access with a generated AST node pointing to a minimal lexical sequence (or a deterministic hash, depending on the module).

**3. Minified Output (Production):**
The bundler receives the transformed code and processes the obfuscated literals. Depending on the frequency of usage, the minifier will either inline the short strings directly or assign them to variables to save bytes.

<!-- prettier-ignore-start -->
```ts
const _="b";const a={a:_,c:data};
```
<!-- prettier-ignore-end -->

## Integration

Use Node.js 22.18 or later in the 22.x series, or Node.js 24.11 or later.

Install the package:

```bash
npm install -D unplugin-keywords
```

The plugin handles keyword imports in JavaScript and TypeScript, including JSX and TSX. It is built on [unplugin](https://github.com/unjs/unplugin) and provides adapters for Vite, Rollup, Rolldown, webpack, Rspack, Rsbuild, and Bun. To migrate from the 2.x esbuild adapter, bundle with Rolldown and use `unplugin-keywords/rolldown`.

Place the keyword plugin first when Bun writes bundled output directly.

Configure your bundler. The Vite adapter excludes keyword modules and keywordified dependencies from pre-bundling automatically.

Register the Vite plugin once at the application level. It installs a worker adapter during builds. Each worker gets a separate local dictionary. Use public keys for messages crossing the worker boundary.

Vite keeps existing keys during HMR. If a newly loaded or edited module requires a key that is already in use to change, Vite reloads the page. A collision in a lazy route is reported when the route loads.

```ts
import { defineConfig } from 'vite';
import keywords from 'unplugin-keywords/vite';

export default defineConfig(({ mode }) => ({
  plugins: [
    keywords({
      isDev: mode === 'development',
      secret: 'my-secret-key',
    }),
  ],
}));
```

**Plugin Options:**

- **`isDev`** _(boolean)_: When `true`, adds a URL-safe suffix derived from the original keyword for debugging (e.g., `"b4XjqtKvT.SET_USER"`). Vite serve always emits debug suffixes, including when this option is false. Use the same effective mode across independent builds that share public keywords.
- **`secret`** _(string)_: Seed for the hashing and counter algorithms. Use a well-formed Unicode string without NUL characters. Changing it can change both local and public identifiers. Coordinate changes across deployments that share public keywords or persisted data. Obfuscation does not protect secrets.
- **`exportMap`** _(boolean | string)_: Exports a JSON file containing the generated keyword mappings for each namespace. When `true`, defaults to `keywords.json` in the project root. When a `string` is provided, it uses that as the file path. Default is `false`.

Keep exported keyword maps and source maps with original sources outside the files you deploy. An existing keyword map can be refreshed at the same path. Use a new path if it is occupied by another file or an older map without the format marker.
Vite writes separate maps for workers and non-client environments (e.g., `keywords.ssr.json`). Keep maps outside served directories and use a different path for each independent build. Keep only the map from a successful build.

Bundlers can retain generated module IDs in unminified JavaScript or in output paths when preserving modules.

To enable type checking and IDE auto-completion, execute the CLI. It will automatically generate type declarations and a `package.json` inside `node_modules/~keywords`, allowing your project to resolve the virtual modules:

```bash
npx keywords
```

> [!TIP]
> During development, the plugin generates declarations for the files it processes. Run the CLI before standalone type checking or declaration emit on a clean checkout, or to include files outside the bundle. For automatic updates on save, run `npx keywords --watch` at the project root. It works without a running bundler. Restart it after changing installed dependencies. On Linux, make sure your editor forwards file changes to the TypeScript language server, including changes under `node_modules/~keywords`. For Bazel workspaces, use [the IDE target](bazel/README.md#editor-support) to keep editor types separate from build inputs.

For Vue 3, Astro 7, MDX, or Svelte 5, run `npx keywords --components` in a trusted workspace. Add `--watch` to follow saved changes. This loads the project’s compilers. External Vue templates must use HTML and stay inside the project.

If multiple applications share a generated package, run the CLI at their common root. Otherwise the last build can replace declarations collected by a different application.

With Vite, keywords work in Vue and Svelte components, Astro frontmatter, bundled scripts and hydrated islands, and MDX expressions. Keep your framework's Vite integration enabled. Use `PK` for values shared between server-rendered markup and a separately bundled client.

When you depend on keywordified libraries, the CLI includes installed direct and transitive dependencies marked `"keywordified": true`. TypeScript must resolve keyword imports in their `.d.ts` files even when your app never imports a keyword module itself. With `NodeNext` or `Bundler`, the generated package resolves when it is reachable from the importing file. If resolution fails, for example through a library linked from outside the project, add these `paths` in the consuming app’s `tsconfig.json`.

```json
{
  "compilerOptions": {
    "paths": {
      "~keywords": ["./node_modules/~keywords/index.d.ts"],
      "~keywords/*": ["./node_modules/~keywords/*.d.ts"]
    }
  }
}
```

## Tri-Module System

`unplugin-keywords` provides three virtual modules. In practice, `~keywords` alone covers the vast majority of use cases—including library exports (see [Library Integration](#library-integration)).

- **`~keywords` (Local Keys):**
  Generates short identifiers (min length: 1, e.g., `"a"`, `"b"`). This is the **default and recommended module** for all use cases: internal state, private members, public API surfaces, and library exports. When all packages pass through the same bundler—either directly or via the `keywordified: true` marker—the lexical dictionary is automatically synchronized.\
  _Convention:_ `import * as K from '~keywords';`

- **`~keywords/public` (Stable Hash):**
  Generates deterministic nine-character tokens (e.g., `"b4XjqtKvT"`). Reserved for contracts between **independently built applications** where dictionary synchronization is impossible—such as RPC schemas between separately deployed services, or `globalThis` variable sharing between isolated bundles. Coordinate the upgrade to 3.x across deployments that share or persist these tokens. If both sides can pass through the same bundler, prefer `~keywords` instead.\
  _Convention:_ `import * as PK from '~keywords/public';`

- **`~keywords/raw` (Literal String):**
  Yields the exact string and reserves it across the build. Use it when a known key must stay available even if the bundler cannot see where it is written, such as a key added to a keyword object at runtime. A reservation that conflicts with a public token fails the build.\
  _Convention:_ `import * as RK from '~keywords/raw';`

Independent builds only check their own inputs. If deployments share public keys, check their combined set of public names and reserved literals for collisions before release.

**Choosing a Module:**
Use `K` by default. The decision to reach for `PK` should be driven by a single question: _"Can both sides of this contract pass through the same bundler?"_ If yes, use `K`. If no (e.g., two separately deployed services communicating via RPC), use `PK`.

Use `PK` for message keys shared between an application and a separately bundled Web Worker.

When an object literal mixes keyword properties with fixed keys, write the fixed keys as usual. The plugin skips local values already used by fixed properties on that object, including keys copied through statically resolvable spreads. A fixed public token that collides reports an error. Keep keyword properties in a dedicated object when spreading keys supplied at runtime.

The same checks apply to fields, methods, and accessors declared on a class. Static members and instance members are checked independently.

For portable collision checks, import keywords directly where you construct the object. Use `RK` for fixed names hidden behind dynamic imports, mutations, getters, or cross-module inheritance.

The plugin also checks ordinary `Object.assign` calls that copy object literals into a fresh object, and object literals that spread frozen objects with known keys. Keep fixed keys explicit with `RK` when getter side effects or other runtime code can change which keys are copied.

## Library Integration

When publishing libraries intended for consumers who also use `unplugin-keywords`, do not use the plugin during your library's build step. Instead, solely use the `keywords` CLI to generate types for development experience.

Publish your JavaScript and `.d.ts` files with their keyword imports intact. If you bundle the library, keep the keyword modules external in both outputs. Add the `"keywordified": true` marker to your `package.json`.

```json
{
  "name": "my-keywordified-lib",
  "keywordified": true
}
```

Include every keywordified library used at runtime in the final app bundle, including transitive dependencies. The app and its libraries share the local keyword values in that build. Vite uses the `keywordified` marker to keep these libraries available for the plugin. With other bundlers, keep them out of the externals list.

> [!NOTE]
> **Declaration Emit.** Without an explicit annotation, TypeScript can emit a computed key such as `[K.HTML]` as a string literal. That literal carries the producer's placeholder value into the consumer's types. Give the exported object an explicit type annotation containing `[K.HTML]`, such as `{ readonly [K.HTML]: 1 }`. Run `npx keywords --check dist/index.d.ts` with the declaration files you publish. [See the annotation in keywordify](https://github.com/cueaz/keywordify/blob/72db77cd4f0dd6aa4e291a168e054b708aba1d30/keywordify/html/src/directive-helpers.ts#L57-L66).

_For a real-world example, see [keywordify](https://github.com/cueaz/keywordify)._

## Bazel Integration

Use the [Bazel integration guide](bazel/README.md) to add keyword support to TypeScript targets and build the final application bundle.

## Example: Class-Based Architectures

The namespace import pattern is applicable in class-based architectures where structural symbols are heavily used for internal state and lifecycle methods.

> [!IMPORTANT]
> Overriding lifecycle methods (e.g., `[K.render]`) requires a modified base class—such as a custom build of Lit—compiled with `unplugin-keywords` to dispatch the hashed keys. Sharing this dictionary across the ecosystem enables consistent obfuscation.

```ts
// Source: https://github.com/lit/lit/blob/main/packages/lit-html/src/directives/async-replace.ts
/**
 * @license
 * Copyright 2026-present cueaz (Modifications)
 * Copyright 2017 Google LLC (Original Work)
 *
 * This snippet has been modified from its original version.
 * SPDX-License-Identifier: BSD-3-Clause
 */

import * as K from '~keywords';

import {
  AsyncDirective,
  type DirectiveParameters,
} from '../async-directive.js';
import { type ChildPart, noChange } from '../lit-html.js';
import { forAwaitOf, Pauser, PseudoWeakRef } from './private-async-helpers.js';

type Mapper<T> = (v: T, index?: number) => unknown;

export class AsyncReplaceDirective extends AsyncDirective {
  private [K.__value]?: AsyncIterable<unknown>;
  private [K.__weakThis] = new PseudoWeakRef(this);
  private [K.__pauser] = new Pauser();

  [K.render]<T>(_value: AsyncIterable<T>, _mapper?: Mapper<T>) {
    return noChange;
  }

  override [K.update](
    _part: ChildPart,
    [value, mapper]: DirectiveParameters<this>,
  ) {
    if (!this[K.isConnected]) {
      this[K.disconnected]();
    }

    if (value === this[K.__value]) {
      return noChange;
    }
    this[K.__value] = value;
    let i = 0;
    const { [K.__weakThis]: weakThis, [K.__pauser]: pauser } = this;

    forAwaitOf(value, async (v: unknown) => {
      while (pauser[K.get]()) {
        await pauser[K.get]();
      }

      const _this = weakThis[K.deref]();
      if (_this !== undefined) {
        if (_this[K.__value] !== value) {
          return false;
        }
        if (mapper !== undefined) {
          v = mapper(v, i);
        }
        _this[K.commitValue](v, i);
        i++;
      }
      return true;
    });

    return noChange;
  }

  protected [K.commitValue](value: unknown, _index: number) {
    this[K.setValue](value);
  }

  override [K.disconnected]() {
    this[K.__weakThis][K.disconnect]();
    this[K.__pauser][K.pause]();
  }

  override [K.reconnected]() {
    this[K.__weakThis][K.reconnect](this);
    this[K.__pauser][K.resume]();
  }
}
```

_In production, all internal properties (e.g., `__value`, `__pauser`) will be completely minified to short sequence identifiers (via `~keywords`), obfuscating internal property names from the bundled Lit component._

> [!TIP]
> Native ECMAScript private fields (`#prop`) are safely mangled by standard minifiers, eliminating the need for plugin obfuscation for internal class state.

## Other Supported Patterns

```ts
// Modular Imports
import { type, 'kebab-case' as kebab } from '~keywords';

// JSX Injection
const View = () => (
  <K.Container>
    <div />
  </K.Container>
);

// Advanced TypeScript Inference
interface StateMachine {
  [K.idle]: typeof K.active;
  value: (typeof K)['kebab-case'];
}

// Module Re-exports
export { internalState as state } from '~keywords';

// UNSUPPORTED: Export All (Lacks static traceability)
export * from '~keywords';
```

## License

MIT
