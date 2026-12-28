/**
 * @license
 * Copyright 2026-present cueaz
 * SPDX-License-Identifier: MIT
 */

export const diagnosticDefinitions = Object.freeze({
  INVALID_OPTIONS: 'input',
  INVALID_KEYWORD: 'input',
  INVALID_MODULE: 'source',
  INVALID_MANIFEST: 'input',
  INVALID_ENCODING: 'input',
  UNSUPPORTED_SYNTAX: 'source',
  KEYWORD_WRITE: 'source',
  PARSE_ERROR: 'source',
  DISCOVERY_ERROR: 'source',
  UNSAFE_DECLARATION: 'source',
  COLLISION: 'allocation',
  INPUT_LIMIT: 'resource',
  IO_ERROR: 'io',
} as const);

export type DiagnosticCode = keyof typeof diagnosticDefinitions;

export interface SourceLocation {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
}

const printable = (text: string, multiline = false) =>
  text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, (character) =>
    multiline && (character === '\n' || character === '\t')
      ? character
      : `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

export class KeywordError extends Error {
  readonly category: (typeof diagnosticDefinitions)[DiagnosticCode];
  readonly location: SourceLocation | undefined;
  readonly frame: string | undefined;

  constructor(
    readonly code: DiagnosticCode,
    readonly detail: string,
    details: {
      cause?: unknown;
      location?: SourceLocation;
      frame?: string;
    } = {},
  ) {
    const location = details.location;
    const label = location
      ? `${printable(location.file)}${location.line === undefined ? '' : `:${location.line}:${(location.column ?? 0) + 1}`}`
      : '';
    const maximumFrameCharacters = 8192;
    const frame =
      details.frame &&
      printable(details.frame.slice(0, maximumFrameCharacters), true)
        .slice(0, maximumFrameCharacters)
        .toWellFormed();
    super(
      `[${code}] ${printable(detail)}${label ? ` (${label})` : ''}${frame ? `\n${frame}` : ''}`,
      { cause: details.cause },
    );
    this.name = 'KeywordError';
    this.category = diagnosticDefinitions[code];
    this.location = details.location;
    this.frame = frame;
  }
}

export const sourceError = (cause: unknown, file: string): KeywordError => {
  if (cause instanceof KeywordError)
    return new KeywordError(cause.code, cause.detail, {
      cause,
      location: cause.location ?? { file },
      ...(cause.frame ? { frame: cause.frame } : {}),
    });
  const loc =
    cause && typeof cause === 'object' && 'loc' in cause
      ? cause.loc
      : undefined;
  const position =
    loc &&
    typeof loc === 'object' &&
    'line' in loc &&
    typeof loc.line === 'number' &&
    'column' in loc &&
    typeof loc.column === 'number'
      ? { line: loc.line, column: loc.column }
      : {};
  return new KeywordError('PARSE_ERROR', 'Cannot completely analyze source.', {
    cause,
    location: { file, ...position },
    ...(cause instanceof Error ? { frame: cause.message } : {}),
  });
};
