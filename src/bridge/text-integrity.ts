/**
 * Pure text-integrity helpers for verifying that payloads inserted into rich web editors
 * arrived completely and in exact order (catching transposed/dropped slices that pass len >= 95%).
 */

export interface TextVerificationResult {
  ok: boolean;
  mode: 'strict' | 'collapsed_newlines' | 'mismatch';
  expectedLen: number;
  actualLen: number;
  expectedHash: string;
  actualHash: string;
  firstDiffIndex: number;
}

export function fnv1aHex(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function normalizeForVerify(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\u200b/g, '')
    .trim();
}

function firstDiff(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a.charCodeAt(i) !== b.charCodeAt(i)) return i;
  }
  return a.length === b.length ? -1 : n;
}

export function verifyInsertedText(expected: string, actual: string): TextVerificationResult {
  const normExpected = normalizeForVerify(expected);
  const normActual = normalizeForVerify(actual);
  const expectedHash = fnv1aHex(normExpected);
  const actualHash = fnv1aHex(normActual);

  if (normExpected === normActual) {
    return {
      ok: true,
      mode: 'strict',
      expectedLen: normExpected.length,
      actualLen: normActual.length,
      expectedHash,
      actualHash,
      firstDiffIndex: -1,
    };
  }

  const collapsedExpected = normExpected.replace(/\n{2,}/g, '\n');
  const collapsedActual = normActual.replace(/\n{2,}/g, '\n');
  if (collapsedExpected === collapsedActual) {
    return {
      ok: true,
      mode: 'collapsed_newlines',
      expectedLen: normExpected.length,
      actualLen: normActual.length,
      expectedHash,
      actualHash,
      firstDiffIndex: -1,
    };
  }

  return {
    ok: false,
    mode: 'mismatch',
    expectedLen: normExpected.length,
    actualLen: normActual.length,
    expectedHash,
    actualHash,
    firstDiffIndex: firstDiff(normExpected, normActual),
  };
}
