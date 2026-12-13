/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

const sourceExtension = String.raw`\.(?:[cm]?[jt]s|[jt]sx)`;
const declarationExtension = String.raw`\.d\.[cm]?ts`;
const componentExtension = String.raw`\.(?:vue|astro|mdx|svelte)`;

export const sourceFile = new RegExp(`${sourceExtension}$`);
export const componentFile = new RegExp(`${componentExtension}$`);
export const declarationFile = new RegExp(`${declarationExtension}$`);
export const typedSourceFile = /\.(?:[cm]?ts|tsx)$/;
export const jsxSourceFile = /\.[jt]sx$/;

// An extensionless virtual ID is eligible for JavaScript transforms. An ID
// with an extension must identify a supported source file.
export const runtimeSourceId = new RegExp(
  String.raw`^\0(?:[^?]*[/\\])?[^./\\?]+(?:\?.*)?$|${sourceExtension}(?:$|\?)`,
);
export const declarationSourceId = new RegExp(
  String.raw`${declarationExtension}(?:$|\?)`,
);
export const componentSourceId = new RegExp(
  String.raw`${componentExtension}(?:$|\?)`,
);
export const nonScriptComponentRequest = new RegExp(
  String.raw`${componentExtension}\?(?:[^#]*&)?(?:type=(?:style|custom)(?=&|$)|(?:raw|url)(?=[=&]|$))`,
);
export const vueTemplateRequest = /\?vue(?:&[^#]*)?&type=template(?:&|$)/;
