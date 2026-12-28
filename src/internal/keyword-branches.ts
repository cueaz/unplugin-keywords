/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { posix } from 'node:path';

import { type NodePath, types as t } from '@babel/core';

import { literalSpecifier } from './chunk-pruning.js';

export interface ChunkImports {
  fileName: string;
  dynamicImports: string[];
}

type Primitive = string | number | boolean | null | undefined;
type Known = { value: Primitive; keyword: boolean };

const plain = (value: Primitive): Known => ({ value, keyword: false });

const keywordFacts = (
  program: t.Program,
  markers: WeakSet<t.StringLiteral>,
) => {
  const values = new WeakMap<t.Node, Known | undefined>();
  let hasEval: boolean | undefined;

  const evaluate = (path: NodePath | NodePath<null>): Known | undefined => {
    const { node } = path;
    if (!node || values.has(node)) return node ? values.get(node) : undefined;
    // Also serves as a conservative result while resolving a cyclic alias.
    values.set(node, undefined);
    const result = resolve(path);
    values.set(node, result);
    return result;
  };

  function resolve(path: NodePath): Known | undefined {
    if (path.isStringLiteral())
      return { value: path.node.value, keyword: markers.has(path.node) };
    if (path.isNumericLiteral() || path.isBooleanLiteral())
      return plain(path.node.value);
    if (path.isNullLiteral()) return plain(null);
    if (path.isIdentifier()) {
      const binding = path.scope.getBinding(path.node.name);
      if (
        !binding?.constant ||
        !binding.path.isVariableDeclarator() ||
        !t.isIdentifier(binding.path.node.id, { name: path.node.name }) ||
        !binding.path.node.init
      )
        return undefined;
      if (binding.kind !== 'const') {
        const declaration = binding.path.parentPath;
        // Rolldown can lower the generated binding to var. Its value is
        // established only after a preceding, unconditional initializer.
        if (
          binding.kind !== 'var' ||
          !declaration?.isVariableDeclaration() ||
          !declaration.parentPath?.isProgram() ||
          declaration.node.end == null ||
          path.node.start == null ||
          path.node.start < declaration.node.end ||
          path.findParent((parent) => parent.isFunction() || parent.isClass())
        )
          return undefined;
        hasEval ??= Boolean(
          t.traverseFast(program, (node) => {
            if (
              t.isCallExpression(node) &&
              t.isIdentifier(node.callee, { name: 'eval' })
            )
              return t.traverseFast.stop;
            return undefined;
          }),
        );
        if (hasEval) return undefined;
      }
      return evaluate(binding.path.get('init'));
    }
    if (path.isUnaryExpression({ operator: '!' })) {
      const operand = evaluate(path.get('argument'));
      if (operand) return { value: !operand.value, keyword: operand.keyword };
    }
    if (path.isUnaryExpression({ operator: 'void' })) return plain(undefined);
    if (path.isMemberExpression()) {
      const { computed, property } = path.node;
      if (
        (!computed && t.isIdentifier(property, { name: 'length' })) ||
        (computed && t.isStringLiteral(property, { value: 'length' }))
      ) {
        const object = evaluate(path.get('object'));
        if (object && typeof object.value === 'string')
          return { value: object.value.length, keyword: object.keyword };
      }
    }
    if (path.isBinaryExpression()) {
      const { operator } = path.node;
      if (operator !== '===' && operator !== '!==') return undefined;
      const left = evaluate(path.get('left'));
      const right = evaluate(path.get('right'));
      if (left && right)
        return {
          value:
            operator === '==='
              ? left.value === right.value
              : left.value !== right.value,
          keyword: left.keyword || right.keyword,
        };
    }
    if (path.isLogicalExpression()) {
      const left = evaluate(path.get('left'));
      if (!left || !continues(path.node.operator, left.value)) return left;
      const right = evaluate(path.get('right'));
      if (right)
        return { value: right.value, keyword: left.keyword || right.keyword };
    }
    if (path.isConditionalExpression()) {
      const test = evaluate(path.get('test'));
      if (!test) return undefined;
      const selected = evaluate(
        path.get(test.value ? 'consequent' : 'alternate'),
      );
      if (selected)
        return {
          value: selected.value,
          keyword: test.keyword || selected.keyword,
        };
    }
    if (path.isSequenceExpression()) {
      const last = path.get('expressions').at(-1);
      if (last) return evaluate(last);
    }
    return undefined;
  }

  return evaluate;
};

const continues = (operator: '&&' | '||' | '??', value: Primitive): boolean =>
  operator === '&&'
    ? Boolean(value)
    : operator === '||'
      ? !value
      : value == null;

const switchRange = (
  path: NodePath<t.SwitchStatement>,
  evaluate: ReturnType<typeof keywordFacts>,
): { first: number; last: number } | undefined => {
  const discriminant = evaluate(path.get('discriminant'));
  if (!discriminant) return undefined;
  let dependsOnKeyword = discriminant.keyword;
  let first = -1;
  let fallback = -1;
  const cases = path.get('cases');
  for (const [index, arm] of cases.entries()) {
    const test = arm.get('test');
    if (!test.node) {
      fallback = index;
      continue;
    }
    const value = evaluate(test);
    if (!value) return undefined;
    dependsOnKeyword ||= value.keyword;
    if (value.value === discriminant.value) {
      first = index;
      break;
    }
  }
  if (!dependsOnKeyword) return undefined;
  if (first === -1) first = fallback;
  const terminator = cases.findIndex(
    ({ node }, index) =>
      index >= first &&
      node.consequent.some(
        (statement) =>
          (t.isBreakStatement(statement) && !statement.label) ||
          t.isReturnStatement(statement) ||
          t.isThrowStatement(statement),
      ),
  );
  return { first, last: terminator < 0 ? cases.length : terminator };
};

// Only the unreachable import is replaced. Tests, effects, declarations and
// lexical scopes in the surrounding control flow are left to the host.
const obsoleteImport = (
  path: NodePath<t.ImportExpression>,
  evaluate: ReturnType<typeof keywordFacts>,
  switches: WeakMap<t.SwitchStatement, ReturnType<typeof switchRange>>,
): boolean => {
  let child: NodePath = path;
  let parent: NodePath | null = child.parentPath;
  while (parent) {
    if (
      parent.isClass() ||
      (parent.isFunction() &&
        !parent.isArrowFunctionExpression() &&
        !parent.isFunctionExpression())
    )
      return false;
    if (parent.isIfStatement() || parent.isConditionalExpression()) {
      if (child.key === 'consequent' || child.key === 'alternate') {
        const test = evaluate(parent.get('test'));
        if (
          test?.keyword &&
          Boolean(test.value) !== (child.key === 'consequent')
        )
          return true;
      }
    } else if (parent.isLogicalExpression() && child.key === 'right') {
      const left = evaluate(parent.get('left'));
      if (left?.keyword && !continues(parent.node.operator, left.value))
        return true;
    } else if (
      (parent.isWhileStatement() && child.key === 'body') ||
      (parent.isForStatement() &&
        (child.key === 'body' || child.key === 'update'))
    ) {
      const test = evaluate(parent.get('test'));
      if (test?.keyword && !test.value) return true;
    } else if (parent.isSwitchCase() && child.listKey === 'consequent') {
      const statement = parent.parentPath;
      if (statement.isSwitchStatement() && typeof parent.key === 'number') {
        if (!switches.has(statement.node))
          switches.set(statement.node, switchRange(statement, evaluate));
        const range = switches.get(statement.node);
        if (
          range &&
          (range.first < 0 ||
            parent.key < range.first ||
            parent.key > range.last)
        )
          return true;
      }
    }
    child = parent;
    parent = child.parentPath;
  }
  return false;
};

const relativeImport = (
  importer: string,
  source: string,
): string | undefined =>
  source.startsWith('./') || source.startsWith('../')
    ? posix.join(posix.dirname(importer), source)
    : undefined;

const canEraseTest = (
  root: NodePath,
  evaluate: ReturnType<typeof keywordFacts>,
): boolean => {
  const pending = [root];
  while (pending.length) {
    const path = pending.pop()!;
    if (!evaluate(path)) return false;
    if (
      path.isStringLiteral() ||
      path.isNumericLiteral() ||
      path.isBooleanLiteral() ||
      path.isNullLiteral()
    )
      continue;
    if (path.isIdentifier()) {
      const declaration = path.scope.getBinding(path.node.name)?.path
        .parentPath;
      const statement = path.getStatementParent();
      // A proven value may still throw if read before its initializer.
      if (
        !declaration?.isVariableDeclaration() ||
        declaration.parentPath !== statement.parentPath ||
        declaration.node.end == null ||
        path.node.start == null ||
        declaration.node.end > path.node.start ||
        declaration.getFunctionParent() !== path.getFunctionParent()
      )
        return false;
      continue;
    }
    if (path.isBinaryExpression())
      pending.push(path.get('left'), path.get('right'));
    else if (path.isLogicalExpression())
      pending.push(path.get('left'), path.get('right'));
    else if (path.isUnaryExpression()) pending.push(path.get('argument'));
    else if (path.isMemberExpression()) pending.push(path.get('object'));
    else if (path.isConditionalExpression())
      pending.push(
        path.get('test'),
        path.get('consequent'),
        path.get('alternate'),
      );
    else if (path.isSequenceExpression()) {
      for (const expression of path.get('expressions'))
        pending.push(expression);
    } else return false;
  }
  return true;
};

type Edit = (start: number, end: number, value: string) => void;

const specializeConditions = (
  program: NodePath<t.Program>,
  evaluate: ReturnType<typeof keywordFacts>,
  markers: WeakSet<t.StringLiteral>,
  code: string,
  replace: Edit,
): void => {
  const erased: { start: number; end: number }[] = [];
  const keepComment = /\/\*!|@(?:license|preserve)\b/;
  program.traverse({
    ConditionalExpression(path) {
      const test = path.get('test');
      const fact = evaluate(test);
      if (!fact?.keyword || !canEraseTest(test, evaluate)) return;
      const { start, end } = path.node;
      const selected = path.get(fact.value ? 'consequent' : 'alternate');
      const { start: from, end: to } = selected.node;
      if (
        start == null ||
        end == null ||
        from == null ||
        to == null ||
        keepComment.test(code.slice(start, from)) ||
        keepComment.test(code.slice(to, end))
      )
        return;

      // The conditional produces a value. Preserve that distinction for
      // method receivers, eval, and anonymous names inferred by assignment.
      const reference =
        selected.isIdentifier() ||
        selected.isMemberExpression() ||
        selected.isOptionalMemberExpression() ||
        selected.isFunction() ||
        selected.isClass();
      const group = !selected.isImportExpression();
      replace(start, from, reference ? '(0, ' : group ? '(' : '');
      replace(to, end, group ? ')' : '');
      erased.push({ start, end: from }, { start: to, end });
    },
  });
  if (!erased.length) return;

  const merged: typeof erased = [];
  for (const range of erased.sort((left, right) => left.start - right.start)) {
    const previous = merged.at(-1);
    if (previous && previous.end >= range.start)
      previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }

  const isErased = ({ node }: NodePath): boolean => {
    const { start, end } = node;
    if (start == null || end == null) return false;
    let low = 0;
    let high = merged.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (merged[middle]!.start <= start) low = middle + 1;
      else high = middle;
    }
    return low > 0 && end <= merged[low - 1]!.end;
  };

  // Keep bindings potentially visible to direct eval, even if every static use was removed.
  if (
    t.traverseFast(program.node, (node) => {
      if (
        t.isCallExpression(node) &&
        t.isIdentifier(node.callee, { name: 'eval' })
      )
        return t.traverseFast.stop;
      return undefined;
    })
  )
    return;
  for (const binding of Object.values(program.scope.bindings)) {
    if (
      !binding.constant ||
      !binding.path.isVariableDeclarator() ||
      !binding.referenced ||
      !binding.referencePaths.every(isErased)
    )
      continue;
    const { init } = binding.path.node;
    const statement = binding.path.parentPath;
    if (
      !t.isStringLiteral(init) ||
      !markers.has(init) ||
      !statement?.isVariableDeclaration() ||
      statement.node.declarations.length !== 1 ||
      !statement.parentPath?.isProgram()
    )
      continue;
    const { start, end } = statement.node;
    if (
      start == null ||
      end == null ||
      keepComment.test(code.slice(start, end))
    )
      continue;
    if (statement.key === 0 && !program.node.directives.length) {
      const blanks = /^\s*/.exec(code.slice(end))?.[0].length ?? 0;
      replace(start, end + blanks, '');
    } else replace(start, end, ';');
  }
};

export const rewriteKeywordBranches = (
  program: NodePath<t.Program>,
  markers: WeakSet<t.StringLiteral>,
  chunk: ChunkImports,
  chunks: Readonly<Record<string, unknown>>,
  specialize: string | undefined,
  replace: Edit,
): Set<string> => {
  const live = new Set<string>();
  const discarded = new Set<string>();
  const evaluate = keywordFacts(program.node, markers);
  const switches = new WeakMap<
    t.SwitchStatement,
    ReturnType<typeof switchRange>
  >();
  const dependencies = new Set(chunk.dynamicImports);
  let hasComputedImport = false;
  program.traverse({
    ImportExpression(path) {
      const { node } = path;
      const specifier = literalSpecifier(node.source);
      if (specifier === undefined) {
        hasComputedImport = true;
        return;
      }
      const file = relativeImport(chunk.fileName, specifier);
      if (!file || !dependencies.has(file) || !Object.hasOwn(chunks, file))
        return;
      if (
        node.start == null ||
        node.end == null ||
        node.options != null ||
        !obsoleteImport(path, evaluate, switches)
      ) {
        live.add(file);
        return;
      }
      discarded.add(file);
      replace(node.start, node.end, '(void 0)');
      path.replaceWith(
        t.inherits(t.unaryExpression('void', t.numericLiteral(0)), node),
      );
    },
  });
  if (specialize !== undefined)
    specializeConditions(program, evaluate, markers, specialize, replace);
  if (hasComputedImport) return new Set();
  for (const file of live) discarded.delete(file);
  return discarded;
};
