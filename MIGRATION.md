# Upgrading from 2.x to 3.x

## Build tools

Use Node.js 22.18 or later on the 22.x line, or Node.js 24.11 or later.

The esbuild, Farm, and Unloader adapters have been removed. If you switch to Rolldown, register `unplugin-keywords/rolldown` in the Rolldown configuration. See [Integration](README.md#integration) for supported bundlers.

## Shared and persisted keys

Public tokens changed from seven to nine characters. The same secret does not preserve 2.x tokens. Upgrade both ends of a shared contract together, including separately bundled workers and clients. Migrate persisted public keys or invalidate the affected data before switching readers.

Local keys are specific to a build. Keep keywordified libraries in the final application bundle. Vite's dev server always adds debug suffixes, so use matching modes when exchanging public keys.

## TypeScript

Automatic type generation now follows the modules processed by your bundler. Run `npx keywords` before standalone type checking on a clean checkout. Use `npx keywords --watch` for updates outside the loaded module graph. For component files, see [TypeScript and IDEs](README.md#typescript-and-ides).

Regenerate library declarations and run `npx keywords --check` with the files you publish. If a computed key was emitted as a string literal, [annotate the exported object](README.md#library-integration) and rebuild.

## Private keyword maps

3.x refuses to overwrite an older map without its format marker. Archive the old map privately and choose a fresh output path. If you process these files in a script, read the `local`, `public`, and `raw` entries explicitly and account for the new `format` field.

Vite writes separate files for client, SSR, and worker builds. See [Plugin options](README.md#plugin-options) for the filenames.
