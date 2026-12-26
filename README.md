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
|                                                                                                                                                                                6.86 kB │ gzip: 2.09 kB                                                                                                                                                                                |                                                                                                                                                                                      5.16 kB │ gzip: 1.99 kB                                                                                                                                                                                      |

> [!NOTE]
> **Baseline Metrics:** Both the "Unmodified" and "Keywordified" metrics represent standard `tsdown` minification. For comparison, the official [`@preact/signals-core@1.14.1`](https://bundlephobia.com/package/@preact/signals-core@1.14.1) release achieves a 5.4 kB Minified / 1.9 kB Gzipped footprint by employing a hand-crafted [`mangle.json`](https://github.com/preactjs/signals/blob/main/mangle.json) for manual property obfuscation.
>
> **Compression Efficiency:** While the uncompressed bundle size is reduced by 24.7%, the gzipped size is only 4.8% smaller. This demonstrates the effectiveness of standard gzip compression on unmodified code: if minimizing the gzipped network payload is the sole objective, adopting this plugin is unnecessary.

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

Upgrading an existing project? See the [2.x to 3.x migration guide](MIGRATION.md).

Install the package:

```bash
npm install -D unplugin-keywords
```

The plugin handles keyword imports in JavaScript and TypeScript, including JSX and TSX. It is built on [unplugin](https://github.com/unjs/unplugin) and provides adapters for Vite, Rollup, Rolldown, webpack, Rspack, Rsbuild, and Bun.

Configure your bundler. Example for Vite:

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

Register the plugin once at the application level. Vite automatically excludes keyword modules and keywordified dependencies from pre-bundling. The plugin also handles workers during builds. Each worker has its own local dictionary.

Vite preserves existing keys during HMR. If an edit or a newly loaded module requires an existing key to change, Vite reloads the page. Collisions in lazy routes are reported when those routes load.

For Bun, place the keyword plugin first when writing bundled output directly.

#### Bun typed bundles and AOT

With Bun 1.5, set `dts: true` to produce JavaScript, declarations and experimental `.aot.ts` source for an application. Place the plugin first and leave identifier minification off. Compile the resulting TypeScript in a separate Bun invocation.

```ts
import keywords from 'unplugin-keywords/bun';

await Bun.build({
  entrypoints: ['./src/app.ts'],
  target: 'bun',
  outdir: './dist',
  dts: true,
  plugins: [keywords({ isDev: false, secret: process.env.KEYWORD_SECRET! })],
});
```

```sh
bun build dist/app.aot.ts --compile --aot --outfile app
```

The typed build follows static relative imports from the entry points, including type imports. Keep keyword-bearing sources on those paths. Package aliases and modules generated by other plugins can bypass this resolution. Use explicit members such as `typeof K.field` or `(typeof K)['a' | 'b']`. A whole namespace type such as `keyof typeof K` would expose the original names.

Bun can omit AOT source for constructs it cannot preserve, including some runtime accesses across nested namespaces. The plugin reports this as a build error. Check the build result before deploying and distribute only the executable. Raw keys, application strings, exported names and debug information can still identify application code. For a reusable keywordified library, keep keyword imports external as described below.

### Plugin Options

- **`isDev`** _(boolean)_: When `true`, adds a URL-safe suffix derived from the original keyword for debugging (e.g., `"b4XjqtKvT.SET_USER"`). Vite serve always emits debug suffixes, including when this option is false. Use the same effective mode across independent builds that share public keywords.
- **`secret`** _(string)_: Seed for the hashing and counter algorithms. Use a well-formed Unicode string without NUL characters. Changing it can change both local and public identifiers. Coordinate changes across deployments that share public keywords or persisted data. Obfuscation does not protect secrets.
- **`exportMap`** _(boolean | string)_: Exports a JSON file containing the generated keyword mappings for each namespace. When `true`, defaults to `keywords.json` in the project root. When a `string` is provided, it uses that as the file path. Default is `false`.

For example, with `exportMap: './private/mapping.json'`, Vite inserts a suffix before the extension for workers and non-client environments. The Vite dev server does not write maps.

| Build | Output |
| --- | --- |
| Client | `./private/mapping.json` |
| SSR | `./private/mapping.ssr.json` |
| Web Worker | `./private/mapping.worker-<hash>.json` |

Use a separate path for each independent build. Keep only the map from a successful build.

> [!WARNING]
> Keyword maps contain the original names. Keep them and source maps containing original sources outside served and deployed directories. Bundlers can retain generated module IDs in unminified JavaScript and in output paths when preserving modules.

## TypeScript and IDEs

> [!TIP]
> During development, the plugin automatically generates and updates declarations for the modules your bundler processes, including during Vite dev, HMR, and watch builds. No separate watcher is required for these updates.

Run the CLI before standalone type checking or declaration emit on a clean checkout, or to include files the bundler hasn't loaded. It generates type declarations and a `package.json` inside `node_modules/~keywords` for TypeScript and IDE auto-completion.

```bash
npx keywords
```

To update declarations on save independently of the bundler, run `npx keywords --watch` at the project root. Restart it after changing installed dependencies. On Linux, make sure your editor forwards changes under `node_modules/~keywords` to the TypeScript language server. For Bazel, use the [IDE target](bazel/README.md#editor-support).

If multiple applications share a generated package, run the CLI at their common root. Otherwise the last build can replace declarations collected by a different application.

### Component files

For Vue 3, Astro 7, MDX, or Svelte 5, run `npx keywords --components` in a trusted workspace. Add `--watch` to follow saved changes. This loads the project’s compilers. External Vue templates must use HTML and stay inside the project.

With Vite, keywords work in Vue and Svelte components, Astro frontmatter, bundled scripts and hydrated islands, and MDX expressions. Keep your framework's Vite integration enabled. Use `PK` for values shared between server-rendered markup and a separately bundled client.

### Consuming keywordified libraries

When you depend on a library with `"keywordified": true`, its declarations can still contain `import * as K from '~keywords'`. The CLI includes marked direct and transitive dependencies. TypeScript must resolve keyword imports in their `.d.ts` files even when your app never imports a keyword module itself. With `NodeNext` or `Bundler`, the generated package resolves when it is reachable from the importing file. If resolution fails, for example through a library linked from outside the project, add these `paths` in the consuming app’s `tsconfig.json`.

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
  Generates short identifiers (min length: 1, e.g., `"a"`, `"b"`). This is the **default and recommended module** for all use cases: internal state, private members, public API surfaces, and library exports. When the application and its libraries are bundled together, they share the same dictionary.\
  _Convention:_ `import * as K from '~keywords';`

- **`~keywords/public` (Stable Hash):**
  Generates deterministic nine-character URL-safe hashes (e.g., `"b4XjqtKvT"`). Reserved for contracts between **independently built applications** where dictionary synchronization is impossible—such as RPC schemas between separately deployed services, or `globalThis` variable sharing between isolated bundles. Use the same secret and development mode on both sides. If both sides are bundled together, prefer `~keywords` instead.\
  _Convention:_ `import * as PK from '~keywords/public';`

- **`~keywords/raw` (Literal String):**
  Yields the exact, unobfuscated string literal (e.g., `RK.click` returns `"click"`). The plugin reserves each raw string across the build. Local keys skip reserved strings. A collision with a public token fails the build.\
  _Convention:_ `import * as RK from '~keywords/raw';`

Independent builds only check their own inputs. If deployments share public keys, check their combined set of public names and reserved literals for collisions before release.

**Choosing a Module:**
Use `K` by default. The decision to reach for `PK` should be driven by a single question: _"Can both sides of this contract be bundled together?"_ If yes, use `K`. If no (e.g., two separately deployed services communicating via RPC), use `PK`.

Use `PK` for message keys shared between an application and a separately bundled Web Worker.

**Mixing fixed and keyword properties**

Write fixed keys as usual in object literals (e.g., `{ click: onClick, [K.state]: 0 }`). The plugin skips conflicting local keys and reports collisions with public tokens. It also checks statically known keys in spreads, frozen objects, and object literals copied into a fresh object with `Object.assign`. For classes, it checks static and instance members separately.

Import keywords directly where you construct the object. If you add a fixed key later, reserve it with `RK` (e.g., `handlers[RK.click] = onClick`). If the keys are unknown until runtime, keep keyword properties in a separate object.

## Library Integration

When publishing a keywordified library, use the `keywords` CLI to generate types during development. Leave the plugin out of the library build so the consuming application can assign the final keyword values.

Publish your `.js` and `.d.ts` files with keyword imports such as `import * as K from '~keywords'` intact. If you bundle either output, keep the keyword modules external. Add `"keywordified": true` to your `package.json`.

```json
{
  "name": "my-keywordified-lib",
  "keywordified": true
}
```

In the consuming application, bundle all keywordified libraries, including transitive dependencies. Keep these libraries out of the externals list. This synchronizes the dictionary across package boundaries without requiring stable hashes (`~keywords/public`). The Vite adapter also excludes these libraries from dependency pre-bundling.

> [!NOTE]
> **Declaration Emit**
>
> When TypeScript infers the type of an exported object, it can replace `[K.HTML]` with a literal key such as `"\0K.HTML"` in the generated `.d.ts`. Even `as const` allows this. To preserve the keyword reference, give the object an [explicit type annotation](https://github.com/cueaz/keywordify/blob/72db77cd4f0dd6aa4e291a168e054b708aba1d30/keywordify/html/src/directive-helpers.ts#L57-L66).
>
> ```ts
> import * as K from '~keywords';
>
> export const flags: { readonly [K.HTML]: 1 } = { [K.HTML]: 1 };
> ```
>
> Check the declarations you publish with `npx keywords --check dist/index.d.ts`.

_For a real-world example, see [keywordify](https://github.com/cueaz/keywordify)._

## Bazel Integration

Use the [Bazel integration guide](bazel/README.md) to add keyword support to TypeScript targets and build the final application bundle.

## Example: Class-Based Architectures

The namespace import pattern is applicable in class-based architectures where structural symbols are heavily used for internal state and lifecycle methods.

> [!IMPORTANT]
> Overriding lifecycle methods (e.g., `[K.render]`) requires a modified base class—such as a custom build of Lit—compiled with `unplugin-keywords` to dispatch the generated keys. Sharing this dictionary across the ecosystem enables consistent obfuscation.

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

_In production, all internal properties (e.g., `__value`, `__pauser`) will be completely minified to short identifiers (via `~keywords`), obfuscating internal property names from the bundled Lit component._

> [!TIP]
> Native ECMAScript private fields (`#prop`) are safely mangled by standard minifiers, eliminating the need for plugin obfuscation for internal class state.

## Other Supported Patterns

```tsx
import * as K from '~keywords';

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
