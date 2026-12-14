/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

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
        id?: number;
        method?: string;
        error?: unknown;
        result?: unknown;
      };
      data = data.subarray(end);
    }
  }
}

for (const mode of ['package', 'bazel'] as const)
  it(`${mode} clears TS2339 in an open project on save without a synthetic file notification`, async ({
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
    const paths = bazel
      ? { '~keywords': ['./.keywords/ide/editor/index.d.ts'] }
      : undefined;
    await writeFile(
      join(root, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          strict: true,
          noEmit: true,
          paths,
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
      args.push('--bazel-sources', 'editor_sources.txt');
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
    async function request(method: string, params: object) {
      const id = ++sequence;
      send({ id, method, params });
      for (;;) {
        const response = await replies.next();
        if (response.done) throw new Error('Language server exited');
        const message = response.value;
        if (message.method && message.id !== undefined)
          send({ id: message.id, result: null });
        else if (message.id === id) {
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
      capabilities: {},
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
    await writeFile(file, edited);
    send({ method: 'textDocument/didSave', params: { textDocument } });
    await expect
      .poll(diagnostics, { timeout: 8000 })
      .toMatchObject({ items: [] });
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
