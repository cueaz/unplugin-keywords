/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

const SOURCE_EXTENSION = String.raw`\.(?:[cm]?[jt]s|[jt]sx)`;
const DECLARATION_EXTENSION = String.raw`\.d\.[cm]?ts`;
const COMPONENT_EXTENSION = String.raw`\.(?:vue|astro|mdx|svelte)`;

export const SOURCE_FILE = new RegExp(`${SOURCE_EXTENSION}$`);
export const COMPONENT_FILE = new RegExp(`${COMPONENT_EXTENSION}$`);
export const DECLARATION_FILE = new RegExp(`${DECLARATION_EXTENSION}$`);
export const TYPED_SOURCE_FILE = /\.(?:[cm]?ts|tsx)$/;
export const JSX_SOURCE_FILE = /\.[jt]sx$/;

// An extensionless virtual ID is eligible for JavaScript transforms. An ID
// with an extension must identify a supported source file.
export const RUNTIME_SOURCE_ID = new RegExp(
  String.raw`^\0(?:[^?]*[/\\])?[^./\\?]+(?:\?.*)?$|${SOURCE_EXTENSION}(?:$|\?)`,
);

export const DECLARATION_SOURCE_ID = new RegExp(
  String.raw`${DECLARATION_EXTENSION}(?:$|\?)`,
);

export const COMPONENT_SOURCE_ID = new RegExp(
  String.raw`${COMPONENT_EXTENSION}(?:$|\?)`,
);

export const NON_SCRIPT_COMPONENT_REQUEST = new RegExp(
  String.raw`${COMPONENT_EXTENSION}\?(?:[^#]*&)?(?:type=(?:style|custom)(?=&|$)|(?:raw|url)(?=[=&]|$))`,
);
export const VUE_TEMPLATE_REQUEST = /\?vue(?:&[^#]*)?&type=template(?:&|$)/;
