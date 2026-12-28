/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { type NodePath, types as t } from '@babel/core';

import type { ObjectPropertyGraph } from './model.js';

export const isExpressionWrapper = (path: NodePath): boolean =>
  path.isParenthesizedExpression() ||
  path.isTSAsExpression() ||
  path.isTSSatisfiesExpression() ||
  path.isTSTypeAssertion() ||
  path.isTSNonNullExpression();

const unwrap = (path: NodePath): NodePath => {
  while (isExpressionWrapper(path)) path = path.get('expression') as NodePath;
  return path;
};

const wrappedReference = (path: NodePath): NodePath => {
  while (
    path.parentPath &&
    path.key === 'expression' &&
    isExpressionWrapper(path.parentPath)
  )
    path = path.parentPath;
  return path;
};

const constBinding = (path: NodePath) => {
  if (!path.isIdentifier()) return;
  const binding = path.scope.getBinding(path.node.name);
  return binding?.kind === 'const' &&
    binding.constant &&
    binding.path.isVariableDeclarator() &&
    binding.path.get('id').isIdentifier()
    ? binding
    : undefined;
};

type ConstBinding = NonNullable<ReturnType<typeof constBinding>>;

const statementOrder = (
  left: NodePath,
  right: NodePath,
): number | undefined => {
  if (left.getFunctionParent() !== right.getFunctionParent()) return undefined;
  const first = left.getStatementParent();
  const second = right.getStatementParent();
  const parent = first.parentPath;
  if (
    !(parent?.isProgram() || parent?.isBlockStatement()) ||
    parent !== second.parentPath ||
    typeof first.key !== 'number' ||
    typeof second.key !== 'number'
  )
    return undefined;
  return first.key - second.key;
};

const spreadDestination = (
  path: NodePath,
): NodePath<t.ObjectExpression> | undefined => {
  const spread = path.parentPath;
  const object = spread?.parentPath;
  if (
    path.key === 'argument' &&
    spread?.isSpreadElement() &&
    object?.isObjectExpression()
  )
    return object;
  return undefined;
};

const startsStatement = (path: NodePath): boolean => {
  const expression = wrappedReference(path);
  const parent = expression.parentPath;
  const statement = expression.getStatementParent();
  if (parent?.isExportDefaultDeclaration() || parent?.isExpressionStatement())
    return parent === statement;
  if (
    expression.key !== 'init' ||
    !parent?.isVariableDeclarator() ||
    parent.key !== 0
  )
    return false;
  const declaration = parent.parentPath;
  return (
    declaration?.isVariableDeclaration() === true &&
    (declaration === statement ||
      (declaration.parentPath === statement &&
        statement.isExportNamedDeclaration()))
  );
};

// A leading spread reads an exported literal before any user code can
// access the binding between its initializer and the copy.
const adjacentLeadingSpread = (
  binding: ConstBinding,
  use: NodePath,
): boolean => {
  if (statementOrder(binding.path, use) !== -1) return false;
  const declaration = binding.path.parentPath;
  if (
    !declaration?.isVariableDeclaration() ||
    binding.path.key !== declaration.node.declarations.length - 1
  )
    return false;
  const destination = spreadDestination(use);
  return (
    destination !== undefined &&
    use.parentPath?.key === 0 &&
    startsStatement(destination)
  );
};

const constantExpression = (path: NodePath): NodePath => {
  let expression = unwrap(path);
  const visited = new Set<t.Identifier>();
  for (;;) {
    const binding = constBinding(expression);
    if (
      !binding?.path.isVariableDeclarator() ||
      visited.has(binding.identifier)
    )
      break;
    visited.add(binding.identifier);
    const value = binding.path.get('init');
    if (!value.node) break;
    expression = unwrap(value);
  }
  return expression;
};

// Use the same binding and wrapper rules for property keys and module boundaries.
export const collectLocalExports = <Key>(
  program: NodePath<t.Program>,
  keys: ReadonlyMap<t.Node, Key>,
  publish: (name: string, key: Key) => void,
) => {
  const forward = (name: string, value: NodePath) => {
    const key = keys.get(constantExpression(value).node);
    if (key) publish(name, key);
  };

  for (const statement of program.get('body')) {
    if (statement.isExportDefaultDeclaration()) {
      forward('default', statement.get('declaration'));
      continue;
    }
    if (
      !statement.isExportNamedDeclaration() ||
      statement.node.source ||
      statement.node.exportKind === 'type'
    )
      continue;
    const declaration = statement.get('declaration');
    if (declaration.isVariableDeclaration({ kind: 'const' })) {
      for (const item of declaration.get('declarations')) {
        const id = item.get('id');
        if (id.isIdentifier()) forward(id.node.name, id);
      }
    }
    for (const item of statement.get('specifiers')) {
      if (!item.isExportSpecifier() || item.node.exportKind === 'type')
        continue;
      const name = item.node.exported;
      forward(t.isIdentifier(name) ? name.name : name.value, item.get('local'));
    }
  }
};

// A data read cannot invalidate the source. Calls, writes, accessors and
// unknown descriptors must still terminate the snapshot proof.
const readsOwnData = (
  reference: NodePath,
  object: t.ObjectExpression,
): boolean => {
  const member = reference.parentPath;
  if (
    !member?.isMemberExpression() ||
    reference.key !== 'object' ||
    member.node.computed ||
    !t.isIdentifier(member.node.property)
  )
    return false;
  const use = wrappedReference(member);
  if (!use.parentPath?.isVariableDeclarator() || use.key !== 'init')
    return false;
  const name = member.node.property.name;
  for (let index = object.properties.length - 1; index >= 0; index--) {
    const property = object.properties[index]!;
    if (t.isSpreadElement(property) || property.computed) return false;
    if (
      t.isIdentifier(property.key, { name }) ||
      t.isStringLiteral(property.key, { value: name })
    )
      return t.isObjectProperty(property) && name !== '__proto__';
  }
  return false;
};

// Deliberately avoid evaluating arbitrary code or expanding alias DAGs.
const literalProperty = (input: NodePath): string | undefined => {
  let budget = 256;

  const visit = (
    path: NodePath,
  ): string | number | bigint | boolean | null | undefined => {
    if (--budget < 0) return;
    const key = constantExpression(path);
    if (
      key.isStringLiteral() ||
      key.isBooleanLiteral() ||
      key.isNumericLiteral()
    )
      return key.node.value;
    if (key.isNullLiteral()) return null;
    if (key.isBigIntLiteral()) return BigInt(key.node.value);
    if (key.isConditionalExpression()) {
      const test = visit(key.get('test'));
      if (test !== undefined)
        return visit(key.get(test ? 'consequent' : 'alternate'));
    }
    if (key.isBinaryExpression({ operator: '+' })) {
      const left = visit(key.get('left'));
      const right = visit(key.get('right'));
      if (left === undefined || right === undefined) return;
      if (typeof left === 'string' || typeof right === 'string')
        return String(left) + String(right);
      if (typeof left === 'bigint' || typeof right === 'bigint')
        return typeof left === 'bigint' && typeof right === 'bigint'
          ? left + right
          : undefined;
      return Number(left) + Number(right);
    }
    if (key.isTemplateLiteral()) {
      const expressions = key.get('expressions');
      let value = '';
      for (const [index, quasi] of key.node.quasis.entries()) {
        if (quasi.value.cooked == null) return;
        value += quasi.value.cooked;
        if (index < expressions.length) {
          const part = visit(expressions[index]!);
          if (part === undefined) return;
          value += String(part);
        }
      }
      return value;
    }
    return undefined;
  };

  const value = visit(input);
  return value === undefined ? undefined : String(value);
};

interface ObjectShape<Key> {
  node: t.ObjectExpression | t.ClassBody;
  hasEffectfulGetter: boolean;
  fixed: Set<string>;
  keywords: Set<Key>;
  spreads: Set<ObjectShape<Key>>;
  spreadInto: Set<ObjectShape<Key>>;
}

const effectfulGetter = (member: t.ObjectMember | t.SpreadElement): boolean => {
  if (!t.isObjectMethod(member, { kind: 'get' })) return false;
  const [statement] = member.body.body;
  if (!statement) return false;
  if (member.body.body.length !== 1 || !t.isReturnStatement(statement))
    return true;
  const { argument } = statement;
  return (
    argument != null &&
    !t.isStringLiteral(argument) &&
    !t.isNumericLiteral(argument) &&
    !t.isBooleanLiteral(argument) &&
    !t.isBigIntLiteral(argument) &&
    !t.isNullLiteral(argument)
  );
};

const propertyShape = <Key>(
  node: ObjectShape<Key>['node'],
): ObjectShape<Key> => ({
  node,
  hasEffectfulGetter:
    t.isObjectExpression(node) && node.properties.some(effectfulGetter),
  fixed: new Set(),
  keywords: new Set(),
  spreads: new Set(),
  spreadInto: new Set(),
});

export const collectObjectPropertyChecks = <Key>(
  objects: readonly NodePath<t.ObjectExpression>[],
  classes: readonly NodePath<t.ClassBody>[],
  keywordKeys: ReadonlyMap<t.Node, Key>,
  staticString: (node: t.Node) => string | undefined,
  file: string,
  hasDirectEval: boolean,
): ObjectPropertyGraph<Key> | undefined => {
  if (!keywordKeys.size) return undefined;

  const objectMethod = (
    call: NodePath<t.CallExpression>,
    name: string,
  ): boolean => {
    const callee = call.get('callee');
    return (
      callee.isMemberExpression() &&
      t.isIdentifier(callee.node.object, { name: 'Object' }) &&
      !callee.scope.getBinding('Object') &&
      (callee.node.computed
        ? staticString(callee.node.property) === name
        : t.isIdentifier(callee.node.property, { name }))
    );
  };

  const frozenLiteral = (path: NodePath) => {
    if (!path.isCallExpression() || !objectMethod(path, 'freeze')) return;
    const [argument, ...rest] = path.get('arguments');
    if (!argument || rest.length) return;
    const literal = unwrap(argument);
    return literal.isObjectExpression() ? literal : undefined;
  };

  const assignments = new WeakMap<t.CallExpression, ObjectShape<Key>>();
  const spreadSnapshots = new WeakMap<t.Node, ObjectShape<Key>>();
  const spreadBindings = new Map<t.Identifier, boolean>();

  const canOnlySpread = (root: ConstBinding): boolean => {
    const visited = new Set([root]);
    for (const binding of visited) {
      const known = spreadBindings.get(binding.identifier);
      if (known === true) continue;
      if (
        known === false ||
        binding.path.parentPath?.parentPath?.isExportNamedDeclaration() ||
        !binding.referencePaths.every((reference) => {
          const path = wrappedReference(reference);
          const parent = path.parentPath;
          if (spreadDestination(path)) return true;
          if (path.key !== 'init' || !parent?.isVariableDeclarator())
            return false;
          const alias = constBinding(parent.get('id'));
          if (!alias) return false;
          visited.add(alias);
          return true;
        })
      ) {
        spreadBindings.set(root.identifier, false);
        return false;
      }
    }
    for (const binding of visited) spreadBindings.set(binding.identifier, true);
    return true;
  };

  const exported = (binding: ConstBinding): boolean =>
    binding.path.parentPath?.parentPath?.isExportNamedDeclaration() === true ||
    binding.referencePaths.some(
      (reference) =>
        reference.isExportNamedDeclaration() ||
        reference.parentPath?.isExportSpecifier(),
    );

  const spreadObject = (argument: NodePath): ObjectShape<Key> | undefined => {
    let source = unwrap(argument);
    const visited = new Set<t.Identifier>();
    for (;;) {
      if (source.isObjectExpression()) return shapeOf(source.node);
      if (source.isCallExpression()) {
        const assigned = assignments.get(source.node);
        if (assigned) return assigned;
        const frozen = frozenLiteral(source);
        return frozen ? shapeOf(frozen.node) : undefined;
      }
      const binding = constBinding(source);
      if (
        !binding?.path.isVariableDeclarator() ||
        visited.has(binding.identifier)
      )
        break;
      visited.add(binding.identifier);
      const value = binding.path.get('init');
      if (!value.node) break;
      const initial = unwrap(value);
      const frozen = frozenLiteral(initial);
      if (frozen) return shapeOf(frozen.node);
      if (hasDirectEval) break;
      const use = wrappedReference(source);
      const snapshot = spreadSnapshots.get(use.node);
      if (snapshot) return snapshot;
      if (canOnlySpread(binding)) {
        source = initial;
        continue;
      }
      if (initial.isObjectExpression() && adjacentLeadingSpread(binding, use))
        return shapeOf(initial.node);
      break;
    }
    return undefined;
  };

  const shapes = new Map<t.ObjectExpression, ObjectShape<Key>>();

  const shapeOf = (node: t.ObjectExpression): ObjectShape<Key> => {
    const known = shapes.get(node);
    if (known) return known;
    const shape = propertyShape<Key>(node);
    shapes.set(node, shape);
    return shape;
  };

  const candidates = new Set<ObjectShape<Key>>();

  const linkCopy = (
    source: ObjectShape<Key>,
    destination: ObjectShape<Key>,
  ): void => {
    destination.spreads.add(source);
    source.spreadInto.add(destination);
  };

  const fixedName = (key: NodePath, computed: boolean): string | undefined => {
    if (!computed && key.isIdentifier()) return key.node.name;
    return staticString(key.node) ?? literalProperty(key);
  };

  const propertyKey = (
    shape: ObjectShape<Key>,
    keyPath: NodePath,
    computed: boolean,
  ) => {
    const key = computed ? constantExpression(keyPath) : keyPath;
    const keyword = keywordKeys.get(key.node);
    if (keyword) {
      shape.keywords.add(keyword);
      candidates.add(shape);
      return;
    }
    const name = fixedName(key, computed);
    // Emitted local and public strings start with an ASCII letter.
    if (name !== undefined && /^[A-Za-z]/.test(name)) shape.fixed.add(name);
  };

  const staticAssignProperties = (
    object: NodePath<t.ObjectExpression>,
    target: boolean,
  ): boolean =>
    object.get('properties').every((member) => {
      // A spread has already materialized own data properties by the time
      // assign runs. Its known copy edges are linked in the object pass.
      if (member.isSpreadElement()) return true;
      if (member.isObjectMethod())
        return (
          member.node.kind === 'method' ||
          (!target && !effectfulGetter(member.node))
        );
      // Unknown computed names cannot erase the other known copy edges.
      return (
        member.node.computed ||
        fixedName(member.get('key'), false) !== '__proto__'
      );
    });

  const copyAssignment = (
    target: NodePath,
    previous: ObjectShape<Key>,
  ): ObjectShape<Key> | undefined => {
    const call = target.parentPath;
    if (
      !call?.isCallExpression() ||
      target.listKey !== 'arguments' ||
      target.key !== 0
    )
      return;
    if (!objectMethod(call, 'assign')) return;
    const sources = call.get('arguments').slice(1).map(unwrap);
    if (
      !sources.every(
        (source): source is NodePath<t.ObjectExpression> =>
          source.isObjectExpression() && staticAssignProperties(source, false),
      )
    )
      return;
    const shape = propertyShape<Key>(previous.node);
    assignments.set(call.node, shape);
    linkCopy(previous, shape);
    for (const source of sources) linkCopy(shapeOf(source.node), shape);
    return shape;
  };

  for (const object of objects) {
    const target = wrappedReference(object);
    if (target.key !== 'init' || !target.parentPath?.isVariableDeclarator()) {
      if (
        target.key === 0 &&
        target.listKey === 'arguments' &&
        staticAssignProperties(object, true)
      )
        copyAssignment(target, shapeOf(object.node));
      continue;
    }
    if (hasDirectEval) continue;
    const binding = constBinding(target.parentPath.get('id'));
    if (!binding || exported(binding)) continue;
    // Walk the owned prefix of the binding's uses. Each copy reads the
    // shape at that statement, including any earlier writes we could prove.
    const uses = binding.referencePaths.map((reference) => ({
      reference: wrappedReference(reference),
      order: statementOrder(reference, binding.path),
    }));
    if (uses.some(({ order }) => order === undefined)) continue;
    uses.sort((left, right) => left.order! - right.order!);
    let shape = shapeOf(object.node);
    let canAssign: boolean | undefined;
    for (const [index, { reference, order }] of uses.entries()) {
      if (!order || order < 0 || uses[index + 1]?.order === order) break;
      if (spreadDestination(reference) && !shape.hasEffectfulGetter) {
        spreadSnapshots.set(reference.node, shape);
        continue;
      }
      if (shape.node === object.node && readsOwnData(reference, object.node))
        continue;
      const call = reference.parentPath;
      if (!call?.isCallExpression() || !startsStatement(call)) break;
      canAssign ??= staticAssignProperties(object, true);
      if (!canAssign) break;
      const copy = copyAssignment(reference, shape);
      if (!copy) break;
      shape = copy;
    }
  }
  for (const object of objects) {
    const shape = shapeOf(object.node);
    for (const property of object.get('properties')) {
      if (property.isSpreadElement()) {
        const copied = spreadObject(property.get('argument'));
        if (!copied) continue;
        // Copying a getter can mutate the source before later keys are copied.
        if (copied.hasEffectfulGetter) continue;
        linkCopy(copied, shape);
        continue;
      }
      propertyKey(shape, property.get('key'), property.node.computed ?? false);
    }
  }
  // Inherited static and instance properties travel along disjoint edges.
  // Allocate shapes before linking so declaration order is irrelevant.
  const classShapes = new Map(
    classes.map(({ node }) => [
      node,
      {
        instance: propertyShape<Key>(node),
        statics: propertyShape<Key>(node),
      },
    ]),
  );
  for (const body of classes) {
    const { instance, statics } = classShapes.get(body.node)!;
    const owner = body.parentPath;
    if (owner.isClass() && owner.node.superClass) {
      const parent = constantExpression(owner.get('superClass') as NodePath);
      const binding = parent.isIdentifier()
        ? parent.scope.getBinding(parent.node.name)
        : undefined;
      const base = parent.isClassExpression()
        ? parent
        : binding?.constant
          ? binding.path
          : undefined;
      const inherited = base?.isClass() && classShapes.get(base.node.body);
      if (inherited) {
        linkCopy(inherited.instance, instance);
        linkCopy(inherited.statics, statics);
      }
    }
    for (const member of body.get('body')) {
      if (
        !member.isClassMethod() &&
        !member.isClassProperty() &&
        !member.isClassAccessorProperty()
      )
        continue;
      if (
        member.node.abstract ||
        ('declare' in member.node && member.node.declare)
      )
        continue;
      propertyKey(
        member.node.static ? statics : instance,
        member.get('key'),
        member.node.computed ?? false,
      );
    }
  }

  // Preserve the spread graph rather than expanding the same source per object.
  for (const shape of candidates) {
    for (const source of shape.spreads) candidates.add(source);
    for (const destination of shape.spreadInto) candidates.add(destination);
  }
  const related = [...candidates];
  if (!related.some((shape) => shape.fixed.size)) return undefined;
  const indices = new Map(related.map((shape, index) => [shape, index]));
  return {
    file,
    objects: related.map((shape) => {
      const start = shape.node.loc?.start;
      return {
        fixed: [...shape.fixed],
        keywords: [...shape.keywords],
        spreadInto: [...shape.spreadInto].map((target) => indices.get(target)!),
        ...(start && { line: start.line, column: start.column }),
      };
    }),
  };
};
