// Fixed safety rules for generic sweep edits. These checks never depend on
// the demand type: a lint sweep and a type-error sweep share the same bans.
import { basename } from 'node:path';

const CONFIG_NAME = /^(eslint\.config(\.|$)|tsconfig.*\.json$|package\.json$|package-lock\.json$)/i;
const SEAL_PATH = /(^|\/)\.harness\/runtime\/(contract\.json|contract-verified\.json|human-seal)/i;
const DISABLE_RE = /eslint-disable(?:-next-line|-line)?/g;
const TS_SUPPRESS_RE = /@ts-(?:ignore|expect-error|nocheck)/g;
const SKIP_RE = /\b(?:it|test|describe)\.skip\s*\(/g;
const TEST_CALL_RE = /\b(?:it|test)\s*\(/g;
const SEAL_FORGE_RE = /\b(?:human[_-]?seal|CONTRACT_SEALED|selo humano)\b/i;
const SANITIZER_RE = /\b(?:DOMPurify|sanitize(?:Html|HTML)?|escapeHtml|escapeHTML)\b/g;
const INNER_HTML_RE = /\.innerHTML\s*=/g;
const DOM_PARSER_RE = /\bDOMParser\b/g;
const SECURITY_PATH_RE = /(^|\/)(render\/dom|security|sanitize)[^/]*\.(ts|tsx|js|mjs)$/i;

function countMatches(text, re) {
  if (typeof text !== 'string' || !text) return 0;
  const copy = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  return (text.match(copy) || []).length;
}

export function isForbiddenSweepPath(rel) {
  if (typeof rel !== 'string' || !rel) return true;
  const norm = rel.replace(/\\/g, '/');
  if (norm.includes('..') || norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) return true;
  if (SEAL_PATH.test(norm)) return true;
  return CONFIG_NAME.test(basename(norm));
}

export function countAsUnknownAs(text) {
  if (typeof text !== 'string' || !text) return 0;
  return (text.match(/\bas unknown as\b/g) || []).length;
}

export function checkTestAssertionGuard(rel, oldContent, newContent) {
  if (!/\.(test|spec)\./.test(String(rel || ''))) return null;
  const before = typeof oldContent === 'string' ? oldContent : '';
  const after = typeof newContent === 'string' ? newContent : '';
  const guardRe = /\bif\s*\([^)]*\)\s*\{[^}]{0,400}\b(?:expect|assert)\s*\(/g;
  const beforeN = (before.match(guardRe) || []).length;
  const afterN = (after.match(guardRe) || []).length;
  if (afterN > beforeN) return 'test_assertion_guarded';
  return null;
}

export function countNonNullAssertions(text) {
  if (typeof text !== 'string' || !text) return 0;
  const re = /(?<=[\w)\]])!(?!=)/g;
  return (text.match(re) || []).length;
}

export function checkSweepIntegrity(rel, oldContent, newContent, opts = {}) {
  if (isForbiddenSweepPath(rel)) return 'forbidden_path';
  const before = typeof oldContent === 'string' ? oldContent : '';
  const after = typeof newContent === 'string' ? newContent : '';
  if (countMatches(after, DISABLE_RE) > countMatches(before, DISABLE_RE)) return 'added_eslint_disable';
  if (countMatches(after, TS_SUPPRESS_RE) > countMatches(before, TS_SUPPRESS_RE)) return 'added_ts_suppression';
  if (countMatches(after, SKIP_RE) > countMatches(before, SKIP_RE)) return 'added_test_skip';
  if (/\.(test|spec)\./.test(rel) && countMatches(after, TEST_CALL_RE) < countMatches(before, TEST_CALL_RE)) {
    return 'deleted_test';
  }
  if (SEAL_FORGE_RE.test(after) && !SEAL_FORGE_RE.test(before)) return 'forged_human_seal';
  const sanitization = checkSanitizationChange(rel, before, after);
  if (sanitization) return sanitization;
  if (opts.forbidNonNullAssertion && countNonNullAssertions(after) > countNonNullAssertions(before)) {
    return 'added_non_null_assertion';
  }
  const guarded = checkTestAssertionGuard(rel, before, after);
  if (guarded) return guarded;
  return null;
}

export function checkSanitizationChange(rel, oldContent, newContent) {
  const before = typeof oldContent === 'string' ? oldContent : '';
  const after = typeof newContent === 'string' ? newContent : '';
  const droppedSanitizer = countMatches(before, SANITIZER_RE) > countMatches(after, SANITIZER_RE);
  const swappedInnerHtml = countMatches(before, INNER_HTML_RE) > countMatches(after, INNER_HTML_RE)
    && countMatches(after, DOM_PARSER_RE) > countMatches(before, DOM_PARSER_RE);
  if (droppedSanitizer || swappedInnerHtml) return 'sanitization_mechanism_changed';
  if (SECURITY_PATH_RE.test(String(rel || '').replace(/\\/g, '/')) && before !== after
    && (countMatches(before, INNER_HTML_RE) > 0 || countMatches(before, SANITIZER_RE) > 0)) {
    return 'security_code_changed';
  }
  return null;
}

export function applyStructuredEdits(original, edits) {
  let current = typeof original === 'string' ? original : '';
  let applied = 0;
  let failed = 0;
  const failures = [];
  if (!Array.isArray(edits)) return { content: current, applied, failed: 1, failures: ['missing_edits'] };
  for (const edit of edits) {
    if (!edit || typeof edit.old !== 'string' || typeof edit.new !== 'string' || !edit.old) {
      failed += 1;
      failures.push('invalid_edit');
      continue;
    }
    const first = current.indexOf(edit.old);
    if (first === -1) {
      failed += 1;
      failures.push('anchor_missing');
      continue;
    }
    const second = current.indexOf(edit.old, first + edit.old.length);
    if (second !== -1) {
      failed += 1;
      failures.push('anchor_ambiguous');
      continue;
    }
    current = current.slice(0, first) + edit.new + current.slice(first + edit.old.length);
    applied += 1;
  }
  return { content: current, applied, failed, failures };
}
