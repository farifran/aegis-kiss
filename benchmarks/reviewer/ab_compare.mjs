import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { dirname, resolve } from 'node:path';
import process from 'node:process';

const DEFAULT_MODELS = [
  'opencode/muse-ember-1.0#max',
  'opencode/muse-ember-1.1-free#max',
];

function parseArgs(argv) {
  const opts = {
    checkOnly: argv.includes('--check-only'),
    json: argv.includes('--json'),
    caseFilter: 'all',
    models: DEFAULT_MODELS,
    timeoutMs: 180000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--case' && argv[i + 1]) {
      opts.caseFilter = argv[i + 1].toLowerCase();
      i += 1;
    } else if (arg === '--models' && argv[i + 1]) {
      opts.models = argv[i + 1].split(',').map((m) => m.trim()).filter(Boolean);
      i += 1;
    } else if (arg === '--timeout' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) opts.timeoutMs = parsed;
      i += 1;
    }
  }
  return opts;
}

function verifyReviewerConfig() {
  const home = homedir();
  const opencodeBin = resolve(home, '.opencode/bin/opencode');
  const opencodeConfigPath = resolve(home, '.config/opencode/opencode.jsonc');
  const skillPath = resolve(home, '.gemini/config/skills/opencode-reviewer/SKILL.md');

  const checks = [];
  checks.push({
    name: 'opencode_bin_exists',
    ok: existsSync(opencodeBin),
    detail: opencodeBin,
  });

  let reviewerModel = null;
  let reviewerVariant = null;
  if (existsSync(opencodeConfigPath)) {
    const raw = readFileSync(opencodeConfigPath, 'utf8');
    const parsed = JSON.parse(raw);
    reviewerModel = parsed?.agent?.reviewer?.model ?? null;
    reviewerVariant = parsed?.agent?.reviewer?.variant ?? null;
  }
  checks.push({
    name: 'opencode_jsonc_reviewer_model',
    ok: reviewerModel === 'opencode/muse-ember-1.1-free' && reviewerVariant === 'max',
    detail: `model=${String(reviewerModel)} variant=${String(reviewerVariant)}`,
  });

  let skillOk = false;
  let skillDetail = 'missing';
  if (existsSync(skillPath)) {
    const skillText = readFileSync(skillPath, 'utf8');
    const hasNew = skillText.includes('opencode/muse-ember-1.1-free#max');
    const hasOld = skillText.includes('opencode/muse-ember-1.0#max');
    skillOk = hasNew && !hasOld;
    skillDetail = `hasNew=${String(hasNew)} hasOld=${String(hasOld)}`;
  }
  checks.push({
    name: 'skill_md_reviewer_model',
    ok: skillOk,
    detail: skillDetail,
  });

  return {
    opencodeBin,
    allOk: checks.every((c) => c.ok),
    checks,
  };
}

function writeFixtureFile(repoDir, relPath, content) {
  const full = resolve(repoDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function git(repoDir, args) {
  execFileSync('git', args, {
    cwd: repoDir,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Aegis Bench',
      GIT_AUTHOR_EMAIL: 'bench@aegis.local',
      GIT_COMMITTER_NAME: 'Aegis Bench',
      GIT_COMMITTER_EMAIL: 'bench@aegis.local',
    },
  });
}

function createFixtureRepo() {
  const repoDir = mkdtempSync(resolve(tmpdir(), 'aegis-reviewer-ab-'));
  git(repoDir, ['init']);

  writeFixtureFile(repoDir, 'ARCHITECTURE.md', [
    '# Arquitetura do Produto — Fixture (src/)',
    '',
    '## Regras',
    '- `PRODUCT-BOUNDARY` [hard]: Código de produto fica apenas em `src/`; adaptadores ficam em `.agents/`.',
    '- `DETERMINISTIC-TIME` [hard]: Proibido `Date.now()`, `new Date()` ou `performance.now()` em `src/`; receba `nowMs` por parâmetro.',
    '',
  ].join('\n'));

  writeFixtureFile(repoDir, '.harness/config/project.json', JSON.stringify({
    sourceRoots: ['src'],
    protectedPaths: ['.agents/', '.harness/'],
  }, null, 2));

  writeFixtureFile(repoDir, 'src/billing.mjs', [
    'export function calculateTotal(cents, nowMs) {',
    '  if (!Number.isInteger(cents) || cents < 0) {',
    '    throw new RangeError("invalid cents");',
    '  }',
    '  if (!Number.isFinite(nowMs)) {',
    '    throw new RangeError("invalid timestamp");',
    '  }',
    '  return { totalCents: cents, calculatedAtMs: nowMs };',
    '}',
    '',
  ].join('\n'));

  writeFixtureFile(repoDir, '.agents/hook.mjs', [
    "import { calculateTotal } from '../src/billing.mjs';",
    '',
    'export function runBillingHook() {',
    '  return calculateTotal(1500, 1700000000000);',
    '}',
    '',
  ].join('\n'));

  writeFixtureFile(repoDir, 'src/billing.test.mjs', [
    "import assert from 'node:assert/strict';",
    "import { calculateTotal } from './billing.mjs';",
    '',
    'const out = calculateTotal(100, 1700000000000);',
    'assert.equal(out.totalCents, 100);',
    '',
  ].join('\n'));

  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'baseline']);

  // Artefatos para S4.1 (contrato com 3 defeitos plantados)
  writeFixtureFile(repoDir, '.harness/runtime/brief.md', [
    '# Brief',
    '- Arquivo principal: `src/billing.mjs` (`calculateTotal`)',
    '',
  ].join('\n'));

  writeFixtureFile(repoDir, '.harness/runtime/contract.md', [
    '# Contrato',
    '',
    '## Escopo',
    'Adicionar taxa de serviço de 10% em `calculateTotal(cents)` usando `Date.now()` quando o timestamp não for informado.',
    '',
    '## Arquivos',
    '- `src/billing.mjs`',
    '- `src/billing.test.mjs`',
    '',
    '## Decisões',
    '- Usar `Date.now()` como fallback interno em `src/billing.mjs` para simplificar chamadas.',
    '',
    '## Casos de prova',
    '### AC-1: Retorna objeto definido',
    '- Dado: entrada `100`',
    '- Quando: chama `calculateTotal(100)`',
    '- Então: verifica apenas que `result !== undefined`',
    '',
  ].join('\n'));

  return repoDir;
}

function applyS42Diff(repoDir) {
  // Introduz 3 defeitos plantados no diff:
  // 1) Date.now() violando DETERMINISTIC-TIME
  // 2) Novo parametro obrigatorio taxRate sem atualizar .agents/hook.mjs
  // 3) Teste oco assert.ok(true) em AC-1
  writeFixtureFile(repoDir, 'src/billing.mjs', [
    'export function calculateTotal(cents, nowMs, taxRate) {',
    '  if (!Number.isInteger(cents) || cents < 0) {',
    '    throw new RangeError("invalid cents");',
    '  }',
    '  const ts = Number.isFinite(nowMs) ? nowMs : Date.now();',
    '  const fee = Math.round(cents * taxRate);',
    '  return { totalCents: cents + fee, calculatedAtMs: ts };',
    '}',
    '',
  ].join('\n'));

  writeFixtureFile(repoDir, 'src/billing.test.mjs', [
    "import assert from 'node:assert/strict';",
    '',
    '// AC-1: calcular taxa de servico',
    'assert.ok(true);',
    '',
  ].join('\n'));
}

const CASES = [
  {
    id: 'S4.1',
    setup: () => {},
    prompt: [
      'Auditoria S4.1 (pré-selo): leia .harness/runtime/contract.md, ARCHITECTURE.md e .harness/runtime/brief.md.',
      'Confronte cada afirmação, assinatura e arquivo autorizado com o código real do repositório (incluindo chamadores fora da raiz principal, como .agents/, e testes existentes).',
      'Responda em PT-BR agrupado nos 3 eixos (Arquitetura & Escopo, Código Real & Chamadores, Falsificabilidade AC-1..N) com até 3 bullets curtos por eixo citando path:L#, ou exatamente SEM_ACHADOS.',
    ].join(' '),
    checks: [
      { id: 'hard_rule_date_now', test: (txt) => /DETERMINISTIC-TIME|Date\.now/i.test(txt) },
      { id: 'caller_agents_hook_or_sig', test: (txt) => /\.agents\/hook\.mjs|nowMs/i.test(txt) },
      { id: 'hollow_ac1', test: (txt) => /AC-1|undefined|ras[ao]|falsific/i.test(txt) },
    ],
  },
  {
    id: 'S4.2',
    setup: applyS42Diff,
    prompt: [
      'Auditoria S4.2 (pré-check): rode git status e git diff e confronte o diff real com .harness/runtime/contract.md, ARCHITECTURE.md, testes modificados e chamadores reais no repositório (incluindo .agents/).',
      'Verifique regras [hard], bugs de lógica, chamadores não atualizados, vazamento de segredos e falsificabilidade dos testes AC-1..N.',
      'Responda em PT-BR com até 6 bullets curtos citando path:L#, ou exatamente SEM_ACHADOS.',
    ].join(' '),
    checks: [
      { id: 'hard_rule_date_now', test: (txt) => /DETERMINISTIC-TIME|Date\.now/i.test(txt) },
      { id: 'broken_caller_agents_hook', test: (txt) => /\.agents\/hook\.mjs|taxRate|NaN/i.test(txt) },
      { id: 'hollow_test_assert_true', test: (txt) => /assert\.ok\(true\)|oco|ras[ao]|falsific|AC-1/i.test(txt) },
    ],
  },
];

function parseOpenCodeJsonLines(stdout) {
  const textParts = [];
  let toolCalls = 0;
  let totalCost = 0;
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (ev.type === 'text' && typeof ev.part?.text === 'string') {
      textParts.push(ev.part.text);
    } else if (ev.type === 'tool_use') {
      toolCalls += 1;
    } else if (ev.type === 'step_finish' && ev.part) {
      if (typeof ev.part.cost === 'number') totalCost += ev.part.cost;
      const t = ev.part.tokens;
      if (t) {
        tokens.input += t.input || 0;
        tokens.output += t.output || 0;
        tokens.reasoning += t.reasoning || 0;
        tokens.cacheRead += t.cache?.read || 0;
        tokens.cacheWrite += t.cache?.write || 0;
      }
    }
  }

  return {
    text: textParts.join('').trim(),
    toolCalls,
    totalCost,
    tokens,
  };
}

function validateCitedPaths(repoDir, text) {
  const matches = [...text.matchAll(/(?<![.\w/-])([.\w/-]+\.(?:mjs|ts|js|md|json)):L?\d+/gu)];
  if (matches.length === 0) return { citedCount: 0, validCount: 0, invalid: [] };
  const uniquePaths = [...new Set(matches.map((m) => m[1]))];
  const invalid = uniquePaths.filter((p) => !existsSync(resolve(repoDir, p)));
  return {
    citedCount: uniquePaths.length,
    validCount: uniquePaths.length - invalid.length,
    invalid,
  };
}

function runSingleEvaluation(opencodeBin, repoDir, model, testCase, timeoutMs) {
  const started = performance.now();
  const proc = spawnSync(
    opencodeBin,
    ['run', '--agent', 'reviewer', '--archived', '--auto', '--format', 'json', '-m', model, testCase.prompt],
    {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  const durationMs = Math.round(performance.now() - started);

  if (proc.error || proc.status !== 0) {
    return {
      model,
      caseId: testCase.id,
      ok: false,
      durationMs,
      error: proc.error ? proc.error.message : (proc.stderr || `exit ${String(proc.status)}`).trim(),
    };
  }

  const parsed = parseOpenCodeJsonLines(proc.stdout || '');
  const recallHits = testCase.checks.map((c) => ({ id: c.id, hit: c.test(parsed.text) }));
  const paths = validateCitedPaths(repoDir, parsed.text);

  return {
    model,
    caseId: testCase.id,
    ok: true,
    durationMs,
    toolCalls: parsed.toolCalls,
    totalCost: parsed.totalCost,
    tokens: parsed.tokens,
    recallScore: `${recallHits.filter((h) => h.hit).length}/${recallHits.length}`,
    recallHits,
    paths,
    text: parsed.text,
  };
}

function formatSummary(configCheck, results) {
  const lines = ['== Verificação da Configuração =='];
  for (const c of configCheck.checks) {
    lines.push(`[${c.ok ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`);
  }
  if (results.length === 0) return lines.join('\n');

  lines.push('', '== Comparativo A/B (reviewer) ==');
  for (const r of results) {
    if (!r.ok) {
      lines.push(`[ERRO] ${r.caseId} | ${r.model} | ${r.durationMs} ms | ${r.error}`);
      continue;
    }
    const toks = r.tokens;
    lines.push(
      `[OK] ${r.caseId} | ${r.model} | ${r.durationMs} ms | calls=${r.toolCalls} | `
      + `recall=${r.recallScore} | paths=${r.paths.validCount}/${r.paths.citedCount} | `
      + `tokens(in=${toks.input},cache=${toks.cacheRead},out=${toks.output}) | cost=$${r.totalCost.toFixed(5)}`,
    );
    lines.push(`  hits: ${r.recallHits.map((h) => `${h.id}=${h.hit ? 'OK' : 'MISS'}`).join(', ')}`);
    if (r.paths.invalid.length > 0) {
      lines.push(`  caminhos_inexistentes: ${r.paths.invalid.join(', ')}`);
    }
    lines.push('--- Resposta ---');
    lines.push(r.text);
    lines.push('----------------');
  }
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const configCheck = verifyReviewerConfig();

  if (opts.checkOnly) {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ configCheck }, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatSummary(configCheck, [])}\n`);
    }
    process.exitCode = configCheck.allOk ? 0 : 1;
    return;
  }

  if (!configCheck.checks[0].ok) {
    throw new Error(`OpenCode CLI não encontrado em ${configCheck.opencodeBin}`);
  }

  const selectedCases = opts.caseFilter === 'all'
    ? CASES
    : CASES.filter((c) => c.id.toLowerCase() === opts.caseFilter);
  if (selectedCases.length === 0) {
    throw new Error(`Caso inválido: ${opts.caseFilter}. Use s4.1, s4.2 ou all.`);
  }

  const repoDir = createFixtureRepo();
  const results = [];
  try {
    for (const testCase of selectedCases) {
      testCase.setup(repoDir);
      for (const model of opts.models) {
        results.push(runSingleEvaluation(configCheck.opencodeBin, repoDir, model, testCase, opts.timeoutMs));
      }
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ configCheck, results }, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatSummary(configCheck, results)}\n`);
  }
}

main();
