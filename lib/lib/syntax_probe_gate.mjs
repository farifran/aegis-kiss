// Light syntax+probe gate before close (2026-12-30), opt-in, local only.
// Forensic finding: truncated model output (SyntaxError, cut mid-code) was
// accepted as non-empty and stamped by restored arm; guarantee rejected it
// but repairs truncated again. This gate costs no model turn: syntax check
// via `node --check`, truncation signals (finish_reason=length, unbalanced
// delimiters), and 3-5 executable probe cases run locally. Broken or
// truncated code never closes; it becomes a concrete repair instruction.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export function checkSyntax(code) {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-syntax-'));
  const file = join(dir, 'candidate.mjs');
  try {
    writeFileSync(file, String(code ?? ''));
    execFileSync(process.execPath, ['--check', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, line: null, message: null };
  } catch (err) {
    const stderr = String(err.stderr || err.message || '');
    const lineMatch = stderr.match(/candidate\.mjs:(\d+)/);
    const msgMatch = stderr.match(/(SyntaxError:[^\n]*)/);
    return { ok: false, line: lineMatch ? Number(lineMatch[1]) : null, message: msgMatch ? msgMatch[1] : stderr.split('\n')[0] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Approximate delimiter balance ignoring strings/comments: truncation signal,
// never a verdict alone when finish_reason says otherwise.
export function delimiterBalance(code) {
  const src = String(code ?? '').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '');
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [];
  for (const ch of src) {
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (Object.values(pairs).includes(ch)) {
      if (stack.pop() !== ch) return { balanced: false, unclosed: stack.length + 1 };
    }
  }
  return { balanced: stack.length === 0, unclosed: stack.length };
}

export async function runProbe(code, cases = []) {
  const failures = [];
  let mod;
  try {
    mod = await import(`data:text/javascript;base64,${Buffer.from(String(code ?? '')).toString('base64')}`);
  } catch (err) {
    return { total: cases.length, passed: 0, failures: [{ name: 'load', error: String(err.message || err) }] };
  }
  for (const c of cases.slice(0, 5)) {
    try {
      const fn = mod[c.call] ?? mod.default;
      if (typeof fn !== 'function') throw new Error(`export ${c.call} is not a function`);
      const got = await fn(...(c.args ?? []));
      if (!isDeepStrictEqual(got, c.expect)) failures.push({ name: c.name, expected: c.expect, got });
    } catch (err) {
      failures.push({ name: c.name, error: String(err.message || err) });
    }
  }
  return { total: Math.min(cases.length, 5), passed: Math.min(cases.length, 5) - failures.length, failures };
}

// Close gate: returns ok only when code is non-empty, not truncated,
// syntactically valid and probe-green. Otherwise a concrete repair payload
// the model can act on without another reviewer turn.
export async function evaluateClose({ code, finishReason = null, probeCases = [] } = {}) {
  const src = String(code ?? '');
  const balance = delimiterBalance(src);
  const truncated = finishReason === 'length' || (src.trim().length > 0 && !balance.balanced);
  const syntax = src.trim() ? checkSyntax(src) : { ok: false, line: null, message: 'empty code' };
  const ledger = {
    finishReason, truncated, unclosedDelimiters: balance.unclosed,
    syntax, probe: null, gate: 'syntax-probe', modelTurns: 0,
  };
  if (!src.trim()) return { ok: false, code: 'EMPTY_CODE', repair: { action: 'resend-complete-code', reason: 'empty code' }, ledger };
  if (truncated) return { ok: false, code: 'CODE_TRUNCATED', repair: { action: 'resend-complete-code', reason: finishReason === 'length' ? 'finish_reason=length: output was cut' : `${balance.unclosed} unclosed delimiter(s): output appears cut`, syntax }, ledger };
  if (!syntax.ok) return { ok: false, code: 'SYNTAX_ERROR', repair: { action: 'fix-syntax', line: syntax.line, reason: syntax.message }, ledger };
  const probe = await runProbe(src, probeCases);
  ledger.probe = probe;
  if (probe.failures.length) return { ok: false, code: 'PROBE_FAILED', repair: { action: 'fix-probe-failures', failures: probe.failures }, ledger };
  return { ok: true, code: 'CLOSE_OK', repair: null, ledger };
}
