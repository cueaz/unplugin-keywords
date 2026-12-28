/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { watch } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

// LSP frames count bytes, including when a URI or a diagnostic contains Unicode.
async function* messages(stream: Readable) {
  let data: Buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    data = Buffer.concat([data, chunk]);
    while (true) {
      const split = data.indexOf('\r\n\r\n');
      if (split < 0) break;
      const length = Number(
        /Content-Length: (\d+)/i.exec(data.toString('ascii', 0, split))?.[1],
      );
      if (!Number.isSafeInteger(length)) throw new Error('Invalid LSP frame');
      const end = split + 4 + length;
      if (data.length < end) break;
      yield JSON.parse(data.toString('utf8', split + 4, end)) as {
        id?: number | string;
        params?: {
          registrations?: {
            id: string;
            method: string;
            registerOptions?: {
              watchers?: { globPattern: string; kind?: number }[];
            };
          }[];
          unregisterations?: { id: string }[];
        };
        method?: string;
        error?: unknown;
        result?: unknown;
      };
      data = data.subarray(end);
    }
  }
}

// TypeScript enables its built-in recursive watcher only on FSEvents and Windows.
const builtin = process.platform === 'darwin' || process.platform === 'win32';
const cases = (['package', 'bazel'] as const).flatMap((mode) =>
  (builtin ? [true, false] : [true]).map((client) => ({ mode, client })),
);

describe('internal/editor', () => {
  for (const { mode, client } of cases)
    it(`${mode} clears TS2339 on save with ${client ? 'client' : 'server'} file watching`, async ({
      onTestFinished,
    }) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'keywords-editor-')),
      );
      const file = join(root, 'app.ts');
      const original =
        "import * as K from '~keywords';\nexport const key = K.first;";
      const edited = original.replace('K.first', 'K.www');
      const bazel = mode === 'bazel';
      const output = bazel ? '.keywords/ide/editor' : 'node_modules/~keywords';
      await writeFile(
        join(root, 'tsconfig.json'),
        JSON.stringify({
          extends: bazel ? `./${output}/paths.json` : undefined,
          compilerOptions: {
            module: 'nodenext',
            strict: true,
            noEmit: true,
          },
          files: ['app.ts'],
        }),
      );
      await writeFile(file, original);
      const args = [resolve('bin/cli.js')];
      if (bazel) {
        await writeFile(join(root, 'editor_sources.txt'), 'app.ts\n');
        await writeFile(
          join(root, 'unused.ts'),
          original.replace('K.first', 'K.unrelated'),
        );
        const summary = 'editor_sources.keywords.jsonl';
        await writeFile(join(root, summary), '["local","npmOnly"]\n');
        args.push('--bazel-sources', 'editor_sources.txt', summary);
      }
      const watcher = spawn(process.execPath, [...args, '--watch'], {
        cwd: root,
        env: { ...process.env, BUILD_WORKSPACE_DIRECTORY: root },
      });
      const closed = once(watcher, 'close');
      let log = '';
      watcher.stderr.setEncoding('utf8').on('data', (chunk) => {
        log += chunk;
      });
      onTestFinished(async () => {
        watcher.kill();
        await closed;
        await rm(root, { recursive: true, force: true });
      });
      await expect
        .poll(() => log, { timeout: 4000 })
        .toContain('Watching for keyword changes');
      if (bazel)
        await writeFile(
          join(root, 'unused.ts'),
          original.replace('K.first', 'K.outside'),
        );
      const server = spawn(
        process.execPath,
        [resolve('node_modules/typescript/bin/tsc'), '--lsp', '--stdio'],
        { cwd: root },
      );
      onTestFinished(() => {
        server.kill();
      });
      const replies = messages(server.stdout);
      let sequence = 0;

      function send(message: object) {
        const body = JSON.stringify({ jsonrpc: '2.0', ...message });
        server.stdin.write(
          `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
      }

      // Only forward real changes to existing declaration entry points covered
      // by the server's workspace subscription. Never notify from didSave.
      const subscriptions = new Set<string>();
      const changed = new Set<string>();
      if (client) {
        const directory = join(root, output);
        const events = watch(directory, (_, name) => {
          if (
            !subscriptions.size ||
            (name !== 'index.d.ts' && name !== 'package.json')
          )
            return;
          changed.add(name);
          send({
            method: 'workspace/didChangeWatchedFiles',
            params: {
              changes: [
                { uri: pathToFileURL(join(directory, name)).href, type: 2 },
              ],
            },
          });
        });
        onTestFinished(() => events.close());
      }

      async function request(method: string, params: object) {
        const id = ++sequence;
        send({ id, method, params });
        for (;;) {
          const response = await replies.next();
          if (response.done) throw new Error('Language server exited');
          const message = response.value;
          if (message.method && message.id !== undefined) {
            if (message.method === 'client/registerCapability') {
              for (const registration of message.params?.registrations ?? []) {
                if (registration.method !== 'workspace/didChangeWatchedFiles')
                  continue;
                for (const { globPattern, kind = 7 } of registration
                  .registerOptions?.watchers ?? []) {
                  if (
                    kind & 2 &&
                    globPattern === `${root.replaceAll('\\', '/')}/**/*`
                  )
                    subscriptions.add(registration.id);
                }
              }
            } else if (message.method === 'client/unregisterCapability') {
              for (const entry of message.params?.unregisterations ?? [])
                subscriptions.delete(entry.id);
            }
            send({ id: message.id, result: null });
          } else if (message.id === id) {
            if (message.error) throw new Error(JSON.stringify(message.error));
            return message.result;
          }
        }
      }

      const rootUri = pathToFileURL(root).href;
      const textDocument = { uri: pathToFileURL(file).href };

      const diagnostics = () =>
        request('textDocument/diagnostic', { textDocument });

      await request('initialize', {
        processId: process.pid,
        rootUri,
        capabilities: client
          ? {
              workspace: {
                didChangeWatchedFiles: { dynamicRegistration: true },
              },
            }
          : {},
        workspaceFolders: [{ uri: rootUri, name: 'app' }],
      });
      send({ method: 'initialized', params: {} });
      send({
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            ...textDocument,
            languageId: 'typescript',
            version: 1,
            text: original,
          },
        },
      });
      expect(await diagnostics()).toMatchObject({ items: [] });
      send({
        method: 'textDocument/didChange',
        params: {
          textDocument: { ...textDocument, version: 2 },
          contentChanges: [{ text: edited }],
        },
      });
      expect(await diagnostics()).toMatchObject({ items: [{ code: 2339 }] });
      // Dynamic registration is a separate LSP request and can arrive after diagnostics.
      if (client)
        await expect.poll(() => subscriptions.size).toBeGreaterThan(0);
      await writeFile(file, edited);
      send({ method: 'textDocument/didSave', params: { textDocument } });
      await expect
        .poll(diagnostics, { timeout: 8000 })
        .toMatchObject({ items: [] });
      if (client) expect(changed.has('index.d.ts')).toBe(true);
      const completion = await request('textDocument/completion', {
        textDocument,
        position: { line: 1, character: 'export const key = K.'.length },
        context: { triggerKind: 2, triggerCharacter: '.' },
      });
      expect(completion).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ label: 'www' }),
        ]),
      });
      if (bazel)
        expect(completion).toMatchObject({
          items: expect.arrayContaining([
            expect.objectContaining({ label: 'npmOnly' }),
          ]),
        });
      expect(completion).not.toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({ label: 'first' }),
        ]),
      });
      expect(
        await readFile(join(root, output, 'index.d.ts'), 'utf8'),
      ).not.toMatch(/\b(?:first|unrelated|outside)\b/);
      expect(log.trim()).toBe('Watching for keyword changes...');
    }, 15000);
});
