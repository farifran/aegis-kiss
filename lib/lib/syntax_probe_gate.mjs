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
import { buildGateFailureEvent, formatGateEvent, parseGateEvent } from './gate_event.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';

const SYNTAX_CHECK_TIMEOUT_MS = 10_000;

function syntaxFailureFromError(err) {
  const stderr = String((err && typeof err === 'object' && 'stderr' in err ? err.stderr : '') || (err instanceof Error ? err.message : err) || '');
  const lineMatch = stderr.match(/candidate\.mjs:(\d+)/);
  const msgMatch = stderr.match(/(SyntaxError:[^\n]*)/);
  return { ok: false, line: lineMatch ? Number(lineMatch[1]) : null, message: msgMatch ? msgMatch[1] ?? null : stderr.split('\n')[0] ?? null };
}

export function checkSyntax(code) {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-syntax-'));
  const file = join(dir, 'candidate.mjs');
  try {
    writeFileSync(file, String(code ?? ''));
    execFileSync(process.execPath, ['--check', file], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      timeout: SYNTAX_CHECK_TIMEOUT_MS, env: buildSanitizedEnv(),
    });
    return { ok: true, line: null, message: null };
  } catch (err) {
    return syntaxFailureFromError(err);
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

function probeExportName(call) {
  return typeof call === 'string' && call.trim() ? call.trim() : 'default';
}

export async function runProbe(code, cases = []) {
  const failures = [];
  let mod;
  try {
    mod = await import(`data:text/javascript;base64,${Buffer.from(String(code ?? '')).toString('base64')}`);
  } catch (err) {
    return { total: cases.length, passed: 0, failures: [{ name: 'load', error: String(err instanceof Error ? err.message : err) }] };
  }
  for (const c of cases.slice(0, 5)) {
    try {
      const name = probeExportName(c.call);
      const fn = name === 'default' ? mod.default : mod[name];
      if (typeof fn !== 'function') throw new Error(`export ${name} is not a function`);
      const got = await fn(...(c.args ?? []));
      if (!isDeepStrictEqual(got, c.expect)) failures.push({ name: c.name, expected: c.expect, got });
    } catch (err) {
      failures.push({ name: c.name, error: String(err instanceof Error ? err.message : err) });
    }
  }
  return { total: Math.min(cases.length, 5), passed: Math.min(cases.length, 5) - failures.length, failures };
}

// Close gate: returns ok only when code is non-empty, not truncated,
// syntactically valid and probe-green. Otherwise a concrete repair payload
// the model can act on without another reviewer turn.
function isCloseTruncated(src, finishReason, balance) {
  if (finishReason === 'length') return true;
  return src.trim().length > 0 && !balance.balanced;
}

/** @param {{ code?: string, finishReason?: string | null, probeCases?: Array<{ name?: string, call?: string, args?: unknown[], expect?: unknown }> }} [options] */
export async function evaluateClose({ code, finishReason = null, probeCases = [] } = {}) {
  const src = String(code ?? '');
  const balance = delimiterBalance(src);
  const truncated = isCloseTruncated(src, finishReason, balance);
  const syntax = src.trim() ? checkSyntax(src) : { ok: false, line: null, message: 'empty code' };
  /** @type {{ finishReason: string | null, truncated: boolean, unclosedDelimiters: number, syntax: { ok: boolean, line: number | null, message: string | null }, probe: { total: number, passed: number, failures: unknown[] } | null, gate: string, modelTurns: number, summary?: string }} */
  const ledger = {
    finishReason, truncated, unclosedDelimiters: balance.unclosed,
    syntax, probe: null, gate: 'syntax-probe', modelTurns: 0,
  };
  // Compact-driver wiring: every outcome carries the one-line ledger
  // summary (attention) and failures carry a parse-validated gate event
  // line + concrete repair. No opinion blocks good code: only syntax,
  // truncation or executable probe failure can bar close.
  const finish = (result) => {
    ledger.summary = summarizeGateLedger(ledger);
    if (!result.ok) {
      const line = formatGateEvent(buildGateFailureEvent({ command: 'close', gate: 'syntax-probe', code: result.code, fixHint: result.repair?.reason ?? (result.repair?.failures?.[0] ? `probe ${result.repair.failures[0].name}: expected ${JSON.stringify(result.repair.failures[0].expected)} got ${JSON.stringify(result.repair.failures[0].got ?? result.repair.failures[0].error)}` : result.repair?.action ?? null) }));
      if (parseGateEvent(line)) result.event = line.trim();
      if (result.repair) result.repair.summary = ledger.summary;
    }
    return result;
  };
  if (!src.trim()) return finish({ ok: false, code: 'EMPTY_CODE', repair: { action: 'resend-complete-code', reason: 'empty code' }, ledger });
  if (truncated) return finish({ ok: false, code: 'CODE_TRUNCATED', repair: { action: 'resend-complete-code', reason: finishReason === 'length' ? 'finish_reason=length: output was cut' : `${balance.unclosed} unclosed delimiter(s): output appears cut`, syntax }, ledger });
  if (!syntax.ok) return finish({ ok: false, code: 'SYNTAX_ERROR', repair: { action: 'fix-syntax', line: syntax.line, reason: syntax.message }, ledger });
  const probe = await runProbe(src, probeCases);
  ledger.probe = probe;
  if (probe.failures.length) return finish({ ok: false, code: 'PROBE_FAILED', repair: { action: 'fix-probe-failures', failures: probe.failures }, ledger });
  return finish({ ok: true, code: 'CLOSE_OK', repair: null, ledger });
}

// Short human-facing one-line summary of a gate ledger.
// Format: 'gate=<gate> truncated=<true|false> syntax=<ok|error> probe=<passed>/<total>'
// Missing probe -> 'probe=none'; missing gate -> 'unknown'; syntax.ok truthy -> 'ok'.
export function summarizeGateLedger(ledger = {}) {
  const gate = ledger && ledger.gate !== null && ledger.gate !== undefined ? String(ledger.gate) : 'unknown';
  const truncated = !!(ledger && ledger.truncated);
  const syntaxOk = !!(ledger && ledger.syntax && ledger.syntax.ok);
  const probe = ledger && ledger.probe;
  const probePart = probe ? `${probe.passed}/${probe.total}` : 'none';
  return `gate=${gate} truncated=${truncated} syntax=${syntaxOk ? 'ok' : 'error'} probe=${probePart}`;
}
