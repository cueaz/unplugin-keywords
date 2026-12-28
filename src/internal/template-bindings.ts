/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import type { types as BabelTypes, NodePath } from '@babel/core';
import { types as t } from '@babel/core';

import type { KeywordImportBinding } from './model.js';

const propertyName = (node: t.Node): string | undefined =>
  t.isIdentifier(node)
    ? node.name
    : t.isStringLiteral(node)
      ? node.value
      : undefined;

const isScriptSetupReturn = (
  setup: NodePath<t.ObjectMethod>,
  declaration: NodePath<t.VariableDeclarator>,
): boolean => {
  const tail = setup.get('body').get('body');
  const last = tail.at(-1);
  const marker = tail.at(-2)?.node;
  if (!last?.isReturnStatement() || !t.isExpressionStatement(marker))
    return false;
  const argument = last.get('argument');
  if (!argument.isIdentifier({ name: '__returned__' })) return false;
  const call = marker.expression;
  return (
    argument.scope.getBinding('__returned__')?.path === declaration &&
    t.isCallExpression(call) &&
    t.isMemberExpression(call.callee, { computed: false }) &&
    t.isIdentifier(call.callee.object, { name: 'Object' }) &&
    t.isIdentifier(call.callee.property, { name: 'defineProperty' }) &&
    t.isIdentifier(call.arguments[0], { name: '__returned__' }) &&
    t.isStringLiteral(call.arguments[1], { value: '__isScriptSetup' })
  );
};

const removeSetupGetters = (
  program: NodePath<t.Program>,
  bindings: ReadonlyMap<string, KeywordImportBinding>,
): void => {
  for (const [name, { source }] of bindings) {
    const binding = program.scope.getBinding(name);
    if (
      !binding?.path.parentPath?.isImportDeclaration() ||
      binding.path.parentPath.node.source.value !== source
    )
      continue;
    for (const reference of binding.referencePaths) {
      const returned = reference.parentPath;
      const getter = returned?.getFunctionParent();
      if (
        !returned?.isReturnStatement() ||
        !getter?.isObjectMethod({ kind: 'get', computed: false }) ||
        getter.node.body.body.length !== 1 ||
        propertyName(getter.node.key) !== name
      )
        continue;
      const object = getter.parentPath;
      const setup = object.getFunctionParent();
      if (
        !object.isObjectExpression() ||
        !setup?.isObjectMethod({ kind: 'method', computed: false }) ||
        propertyName(setup.node.key) !== 'setup'
      )
        continue;
      const declaration = object.parentPath;
      // Only Vue's generated forwarding object is replaced. A getter in
      // authored setup code still runs with its original keyword binding.
      if (
        declaration.isVariableDeclarator() &&
        isScriptSetupReturn(setup, declaration)
      )
        getter.remove();
    }
  }
};

export function createTemplateImport(
  binding: KeywordImportBinding,
  local: t.Identifier,
) {
  const specifier =
    binding.imported === null
      ? t.importNamespaceSpecifier(local)
      : t.importSpecifier(local, t.stringLiteral(binding.imported));
  const declaration = t.importDeclaration(
    [specifier],
    t.stringLiteral(binding.source),
  );
  if (binding.typeOnly) declaration.importKind = 'type';
  return declaration;
}

export function prepareVueBindings(
  program: NodePath<BabelTypes.Program>,
  bindings: ReadonlyMap<string, KeywordImportBinding>,
  templateModule: boolean,
): void {
  if (!templateModule) removeSetupGetters(program, bindings);
  const declarations: t.ImportDeclaration[] = [];
  const imports = new Map<string, t.Identifier>();
  for (const statement of program.get('body')) {
    const render = statement.isExportNamedDeclaration()
      ? statement.get('declaration')
      : statement;
    if (!render.isFunctionDeclaration() || !render.node.id) continue;
    const name = render.node.id.name;
    const renderer = templateModule
      ? /^(ssrRender|render)$/
      : /^_sfc_(ssrRender|render)$/;
    if (!renderer.test(name)) continue;
    const setup = render.scope.getBinding('$setup');
    if (setup?.kind !== 'param') continue;
    render.traverse({
      MemberExpression(path) {
        const { object, property, computed } = path.node;
        if (
          !t.isIdentifier(object, { name: '$setup' }) ||
          path.scope.getBinding('$setup') !== setup
        )
          return;
        const local = computed
          ? t.isStringLiteral(property) && property.value
          : propertyName(property);
        if (typeof local !== 'string') return;
        const binding = bindings.get(local);
        if (!binding) return;
        let identifier = imports.get(local);
        if (!identifier) {
          identifier = program.scope.generateUidIdentifier('v');
          imports.set(local, identifier);
          declarations.push(
            createTemplateImport(binding, t.cloneNode(identifier)),
          );
        }
        path.replaceWith(t.inherits(t.cloneNode(identifier), path.node));
      },
    });
  }
  if (declarations.length) program.unshiftContainer('body', declarations);
  program.scope.crawl();
}
