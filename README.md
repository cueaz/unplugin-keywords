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

A build plugin for minifying and obfuscating string literals in JavaScript and TypeScript, from object keys to event names.

A minifier can shorten `const SET_USER = "SET_USER"` to `const a = "SET_USER"`. The string inside the quotes stays the same. To shorten it too, the code that dispatches the action and the code that handles it have to agree on a new value.

With `unplugin-keywords`, both sides import the same name and the bundler picks a short string for it. You can use the same approach for object keys, event names, and method calls, even when the two sides live in different packages.

## How It Works

Import `~keywords` as a namespace. We recommend `import * as K` because it makes every keyword easy to spot, whether you use it as a property or a value.

```ts
import * as K from '~keywords';

const action = {
  [K.type]: K.SET_USER,
  [K.payload]: data,
};

dispatch(action);
```

In the action handler, import `K` the same way. Here `K.type` is a property key and `K.SET_USER` is the string you match in a `case` label.

```js
import * as K from '~keywords';

export function handleAction(action) {
  switch (action[K.type]) {
    case K.SET_USER:
      setUser(action[K.payload]);
      break;
  }
}
```

In a production build of this example, `K.type` became `"M"`, `K.SET_USER` became `"W"`, and `K.payload` became `"d"`. Here are the two sides with those values written inline.

```js
dispatch({ M: 'W', d: data });

export function handleAction(action) {
  switch (action.M) {
    case 'W':
      setUser(action.d);
      break;
  }
}
```

The plugin follows the imported bindings, so every use of `K.SET_USER` in the bundle gets the same value. Your bundler may inline the strings or store them together for reuse. The actual letters can change between builds.

## Motivation vs. Property Mangling

Property mangling works well when you control every access to a property. Suppose your application uses `type` both on internal actions and on JSON objects it receives from an API. You want to shorten `action.type` and leave `response.type` alone. A mangling rule based on the name `type` alone would treat them alike.

- **Choose individual uses.** Write `action[K.type]` and keep `response.type`. The choice lives alongside the code that uses the property. With a property mangler such as Terser's `mangle.properties`, you might instead adopt a naming convention, reserve names, or maintain a mapping like Preact's [`mangle.json`](https://github.com/preactjs/signals/blob/main/mangle.json).
- **Adopt it gradually.** Start with one action and its handlers, or one class and its callers. Once you've updated every reader and writer of that key, you can ship the change without converting unrelated properties or packages.
- **Share keys across packages.** Two builds that mangle properties independently can choose different names for the same property. A [keywordified library](#library-integration) ships its `import * as K from '~keywords'` statements intact and marks its package with `"keywordified": true`. The consumer's bundler assigns names to the library and the application together. For separately deployed services, `~keywords/public` lets both sides derive the same value independently.
- **Shorten values too.** In `[K.type]: K.SET_USER`, property mangling alone leaves the action name untouched. You can also use keywords in literal types (`const mode: typeof K.extract | typeof K.transform = K.extract`) or refer to strings with spaces (`throw new Error(K['Invalid State'])`). Keep the original text if someone needs to read that message in production.

The trade-off is the extra syntax in expressions like `action[K.type]`. The Signals example below shows how much space that saved in a library with many internal properties.

## Visual Demo: `@preact/signals-core`

In Signals, each queued effect keeps a reference to the next one. The name `_nextBatchedEffect` still appears four times in the [minified original](demo/signals/dist_sample/original.min.js). In the [keywordified build](demo/signals/dist_sample/keywordified.min.js), the name disappears from the bundle while the source still reads `effect[K._nextBatchedEffect]`.

|                                                                                                                                [Unmodified](https://github.com/cueaz/unplugin-keywords/blob/main/demo/signals/src/original.ts) (Standard Minification)                                                                                                                                |                                                                                                                                    [Keywordified](https://github.com/cueaz/unplugin-keywords/blob/main/demo/signals/src/keywordified.ts) (Literal Obfuscation)                                                                                                                                    |
| :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------: |
| <picture><source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/cueaz/unplugin-keywords/refs/heads/main/demo/signals/dist_sample/original.min.js.light.png" width="400"><img src="https://raw.githubusercontent.com/cueaz/unplugin-keywords/refs/heads/main/demo/signals/dist_sample/original.min.js.dark.png" width="400" alt="Original"></picture> | <picture><source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/cueaz/unplugin-keywords/refs/heads/main/demo/signals/dist_sample/keywordified.min.js.light.png" width="400"><img src="https://raw.githubusercontent.com/cueaz/unplugin-keywords/refs/heads/main/demo/signals/dist_sample/keywordified.min.js.dark.png" width="400" alt="Keywordified"></picture> |
|                                                                                                                                                                                6.86 kB │ gzip: 2.09 kB                                                                                                                                                                                |                                                                                                                                                                                      5.16 kB │ gzip: 1.99 kB                                                                                                                                                                                      |

Both samples use the same `tsdown` minification settings. The JavaScript shrank from **6,855 to 5,160 bytes** (24.7%). Gzip already compresses repeated names well, so the difference on the wire was smaller at **2,092 versus 1,992 bytes** (4.8%). If transfer size drives your decision, compare the compressed output of your own application.

The baseline here is the demo's unmodified source. Preact also maintains its own [property mapping](https://github.com/preactjs/signals/blob/main/mangle.json). For a separate comparison, see the [published `@preact/signals-core@1.14.1` package](https://bundlephobia.com/package/@preact/signals-core@1.14.1).

_For more information, see the [demo documentation](https://github.com/cueaz/unplugin-keywords/blob/main/demo/signals/README.md)._

## Integration

Install the package:

```bash
npm install -D unplugin-keywords
```

The plugin handles keyword imports in JavaScript and TypeScript, including JSX and TSX. It is built on [unplugin](https://github.com/unjs/unplugin) and provides adapters for Vite, Rollup, Rolldown, webpack, Rspack, and Bun.

For example, register the plugin in `vite.config.ts`.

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

Register the plugin once in the application that builds the final bundle. Vite automatically excludes keyword modules and keywordified dependencies from pre-bundling. The plugin also handles workers during builds. Each worker has its own local dictionary.

Vite preserves existing keys during HMR. If an edit or a newly loaded module requires an existing key to change, Vite reloads the page. Collisions in lazy routes are reported when those routes load.

For Bun, place the keyword plugin first when writing bundled output directly. The plugin does not support Bun’s `dts: true` option.

<details>
<summary>Build an executable with Bun 1.5’s experimental AOT compiler</summary>

Pass the TypeScript entry point directly to `Bun.build`. Use explicit keyword types such as `typeof K.field` or `(typeof K)['a' | 'b']`.

```ts
import keywords from 'unplugin-keywords/bun';

await Bun.build({
  entrypoints: ['./src/app.ts'],
  target: 'bun',
  compile: { aot: true, outfile: './app' },
  plugins: [keywords({ isDev: false, secret: process.env.KEYWORD_SECRET! })],
});
```

If a file uses keywords and is imported only through `import type`, run `npx keywords` before type checking on a clean checkout. Bun may otherwise accept invalid assignments from that file.

Distribute the executable without the keyword map. Raw keys remain readable. To omit function source text, set `functionSource: false` in `compile`.

</details>

### Plugin Options

- **`isDev`** _(boolean)_: When `true`, adds a URL-safe suffix derived from the original keyword for debugging (e.g., `"b4XjqtKvT.SET_USER"`). Vite serve always emits debug suffixes, including when this option is false. Use the same effective mode across independent builds that share public keywords.
- **`secret`** _(string)_: Seed for both local identifiers and public hashes. Use a well-formed Unicode string without NUL characters. Changing it can change both local and public identifiers. Coordinate changes across deployments that share public keywords or persisted data. Obfuscation does not protect secrets.
- **`exportMap`** _(boolean | string)_: Exports a JSON file containing the generated keyword mappings for each namespace. When `true`, defaults to `keywords.json` in the project root. When a `string` is provided, it uses that as the file path. Default is `false`.

For example, with `exportMap: './private/mapping.json'`, Vite inserts a suffix before the extension for workers and non-client environments. The Vite dev server does not write maps.

| Build | Output |
| --- | --- |
| Client | `./private/mapping.json` |
| SSR | `./private/mapping.ssr.json` |
| Web Worker | `./private/mapping.worker-<hash>.json` |

Give independent builds separate map paths. Use the map from the same successful build as the bundle you are debugging.

> [!WARNING]
> Keyword maps contain the original names. Keep them and source maps containing original sources outside served and deployed directories. Bundlers can retain generated module IDs in unminified JavaScript and in output paths when preserving modules.

## Tri-Module System

Choose the module by asking where the string will be read. Start with `K` for code bundled together, including [library exports](#library-integration).

| Import | Example | Production value |
| --- | --- | --- |
| `import * as K from '~keywords'` | `K.state` | A short local string such as `"a"` |
| `import * as PK from '~keywords/public'` | `PK.SET_USER` | A stable nine-character URL-safe hash such as `"b4XjqtKvT"` |
| `import * as RK from '~keywords/raw'` | `RK.click` | Exactly `"click"` |

**Local keys (`K`)** can be as short as one character. An application and the libraries bundled with it share one dictionary. The next build may choose different values, so keep local keys out of persisted data.

**Public keys (`PK`)** let independently built programs agree on a value. For example, if you send the action above to a separately bundled Web Worker, use `PK.type`, `PK.SET_USER`, and `PK.payload` on both sides of `postMessage`. The same rule applies to RPC messages between services and `globalThis` properties shared by separate bundles. Use the same secret and development mode on both sides.

Independent builds only check their own inputs. If deployments share public keys, check their combined set of public names and reserved literals for collisions before release.

**Raw keys (`RK`)** preserve the original string and reserve it across the build. For example, `RK.click` evaluates to `"click"`. No local key can take that value, and a public hash collision with it fails the build.

### Mixing fixed and keyword properties

Import `K` where you create the object and write fixed keys as usual.

```ts
const handlers = { click: onClick, [K.state]: 0 };
```

The plugin can see both keys here, so it won’t assign `"click"` to `K.state`. If a public hash collides with a fixed key, the build fails.

If you add a second handler later in another module, use `handlers[RK.focus] = onFocus` to reserve `"focus"`. If you only learn the keys at runtime, keep them in a separate object.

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
```

Re-export individual names explicitly. `export * from '~keywords'` is unsupported because the virtual module has no predefined list of exports.

## Example: Class-Based Architectures

A base class calls `this.render()` and a subclass overrides `render()`. Both must use the same method name. In this adaptation of Lit’s `AsyncReplaceDirective`, the subclass declares `[K.render]` and the base class calls `this[K.render]()`.

> [!IMPORTANT]
> This example requires a modified build of Lit. Bundle the base class, the directive, and the helpers that use these keys together. Stock Lit calls `render` by its original name.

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

The directive can use descriptive names such as `__weakThis` and `__pauser` in the source while the production bundle uses short keys for those fields and for calls across classes.

> [!TIP]
> For state used only inside one class, consider native private fields (`#prop`). Minifiers can shorten these names without any coordination with other classes.

## License

MIT
