/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

import { types as t } from '@babel/core';

export const staticString = (node: t.Node): string | undefined => {
  const expressions = [node];
  const parts: string[] = [];
  while (expressions.length) {
    const part = expressions.pop()!;
    if (t.isStringLiteral(part)) parts.push(part.value);
    else if (t.isTemplateLiteral(part) && !part.expressions.length) {
      const value = part.quasis[0]?.value.cooked;
      if (value == null) return undefined;
      parts.push(value);
    } else if (t.isBinaryExpression(part, { operator: '+' }))
      expressions.push(part.right, part.left);
    else return undefined;
  }
  return parts.join('');
};
