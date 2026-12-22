// Driver mecânico do corpus difícil: replaya cada caso pelo protocolo
// caixa-preta (observe/act) com selo/review humanos simulados pelo
// harness. Offline e determinístico: nenhum modelo, nenhuma rede.
// Pontua fechamento (READY_TO_COMMIT), turnos (comandos do modelo),
// bytes de protocolo (entrada+saída) e recuperação de fault injetada.
//
// Uso: node benchmarks/corpus/run_corpus.mjs [--json] [--only <id>]
//      [--stratum <nome>] [--baseline]  (--baseline regrava BASELINE.md)

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { executeVerifyContract } from '../../lib/lib/human_seal.mjs';
import { codingAgentEnvVars } from '../../lib/lib/subprocess_env.mjs';
import { resolveRuntimePaths } from '../../lib/lib/workspace_observer.mjs';
import { CORPUS, STRATA, decisionFor, validateCorpus } from './corpus.mjs';

const rootDir = resolve(import.meta.dirname, '../..');
const codingAgentEnvSet = new Set(codingAgentEnvVars);

function humanEnvFor(dir) {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !codingAgentEnvSet.has(key)),
  );
  return { ...clean, AEGIS_ROOT: dir, AEGIS_MCP_HOME: resolve(dir, '.aegis-corpus-home') };
}

function writeDeep(base, relPath, content) {
  const target = resolve(base, relPath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

class Driver {
  constructor(repo) {
    this.repo = repo;
    this.turns = 0;
    this.humanActions = 0;
    this.protocolBytes = 0;
  }

  #cli(args, input = null) {
    this.turns += 1;
    if (input) this.protocolBytes += Buffer.byteLength(input, 'utf8');
    const result = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), ...args], {
      cwd: this.repo, env: humanEnvFor(this.repo), encoding: 'utf8', input,
    });
    this.protocolBytes += Buffer.byteLength(result.stdout ?? '', 'utf8');
    let envelope = null;
    try { envelope = JSON.parse(result.stdout); } catch { /* erro registrado pelo chamador */ }
    return { status: result.status, envelope, stderr: result.stderr ?? '' };
  }

  observe() {
    return this.#cli(['observe']);
  }

  act(envelope, payload = {}) {
    return this.actAs(envelope, envelope?.action?.id, payload);
  }

  actAs(envelope, actionId, payload = {}) {
    const request = JSON.stringify({ action: actionId, revision: envelope?.revision, payload, then: [] });
    return this.#cli(['act'], request);
  }

  async seal() {
    this.humanActions += 1;
    const chunks = [];
    const status = await executeVerifyContract({
      paths: resolveRuntimePaths(this.repo),
      args: [],
      env: humanEnvFor(this.repo),
      stdinIsTTY: true,
      stdoutIsTTY: true,
      stderrIsTTY: true,
      readConfirmation: async () => 's',
      writeStdout: (chunk) => chunks.push(String(chunk)),
      writeStderr: (chunk) => chunks.push(String(chunk)),
    });
    return { status, output: chunks.join('') };
  }
}

function setupRepo(corpusCase) {
  const repo = mkdtempSync(resolve(tmpdir(), `aegis-corpus-${corpusCase.id}-`));
  const config = {
    sourceRoots: corpusCase.config?.sourceRoots ?? ['src'],
    ...(corpusCase.config?.reviewer ? { independentReviewerId: corpusCase.config.reviewer } : {}),
    ...(corpusCase.config?.sensitivePaths ? { sensitivePaths: corpusCase.config.sensitivePaths } : {}),
  };
  writeDeep(repo, '.harness/config/project.json', `${JSON.stringify(config, null, 2)}\n`);
  mkdirSync(resolve(repo, '.harness/runtime'), { recursive: true });
  for (const [path, content] of Object.entries(corpusCase.seed)) writeDeep(repo, path, content);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'corpus@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Corpus'], { cwd: repo });
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'seed'], { cwd: repo });
  if (corpusCase.fault === 'md-only') {
    writeDeep(repo, '.harness/runtime/brief.md', '# brief\n');
    writeDeep(repo, '.harness/runtime/contract.md', '# contrato órfão sem JSON\n');
  }
  return repo;
}

const byteLen = (text) => Buffer.byteLength(text, 'utf8');
const sumBytes = (files) => Object.values(files).reduce((sum, content) => sum + byteLen(content), 0);

/** Replaya um caso; nunca lança por falha de protocolo — registra e pontua. */
export async function runCase(corpusCase) {
  const startedAt = Date.now();
  const repo = setupRepo(corpusCase);
  const driver = new Driver(repo);
  const errors = [];
  const reviewDigest = createHash('sha256').update(`corpus:${corpusCase.id}`).digest('hex');
  let faultRecovered = corpusCase.fault ? false : null;
  let envelope = null;

  const expect = (condition, label, detail = '') => {
    if (!condition) errors.push(detail ? `${label}: ${detail}` : label);
    return condition;
  };

  try {
    let step = driver.observe();
    envelope = step.envelope;
    if (!expect(envelope, 'observe inicial sem envelope', step.stderr)) throw new Error('sem envelope');

    if (envelope.state === 'IDLE') {
      step = driver.act(envelope, { demand: corpusCase.demand });
      envelope = step.envelope;
      expect(step.status === 0 && envelope?.action?.id === 'submit_decision',
        'start não projetou submit_decision', JSON.stringify(envelope?.errors ?? step.stderr));
    } else if (corpusCase.fault === 'md-only') {
      faultRecovered = envelope.errors?.[0]?.code === 'CONTRACT_MD_ONLY'
        && envelope.action?.id === 'submit_decision';
      expect(faultRecovered, 'md-only não projetou CONTRACT_MD_ONLY+submit_decision',
        JSON.stringify(envelope.errors));
    }

    if (corpusCase.ask) {
      const ask = corpusCase.ask;
      if (ask.kind === 'declare_gap') {
        step = driver.actAs(envelope, 'declare_gap', { trigger: ask.trigger, gaps: ask.gaps });
        envelope = step.envelope;
        expect(envelope?.action?.id === 'formulate_questions', 'declare_gap não projetou formulate_questions',
          JSON.stringify(envelope?.errors));
        step = driver.act(envelope, { source: 'question_agent', questions: ask.questions });
      } else {
        step = driver.actAs(envelope, 'ask_user', { trigger: ask.trigger, questions: ask.questions });
      }
      envelope = step.envelope;
      expect(envelope?.action?.id === 'answer_questions' && envelope?.actor === 'human',
        'pergunta não projetou answer_questions humano', JSON.stringify(envelope?.errors));
      driver.humanActions += 1;
      step = driver.act(envelope, { answers: ask.answers });
      envelope = step.envelope;
      expect(envelope?.action?.id === 'submit_decision', 'resposta não voltou a submit_decision',
        JSON.stringify(envelope?.errors));
    }

    const decision = decisionFor(corpusCase);
    if (corpusCase.fault === 'stale-revision') {
      step = driver.act({ ...envelope, revision: 'velha' }, decision);
      faultRecovered = step.envelope?.errors?.[0]?.code === 'STATE_STALE';
      expect(faultRecovered, 'revisão velha não gerou STATE_STALE', JSON.stringify(step.envelope?.errors));
      envelope = step.envelope;
    }
    if (corpusCase.fault === 'bad-file') {
      const bad = { ...decision, authorizedFiles: ['README.md', ...decision.authorizedFiles] };
      step = driver.act(envelope, bad);
      faultRecovered = step.envelope?.errors?.[0]?.category === 'INPUT';
      expect(faultRecovered, 'arquivo fora da raiz não gerou erro INPUT', JSON.stringify(step.envelope?.errors));
      envelope = step.envelope;
    }

    step = driver.act(envelope, decision);
    envelope = step.envelope;
    expect(step.status === 0, 'submit_decision recusado', JSON.stringify(envelope?.errors ?? step.stderr));

    if (envelope?.state === 'REVIEW_REQUIRED') {
      expect(envelope.action?.id === 'attest_review', 'review sem attest_review', envelope.action?.id);
      driver.humanActions += 1;
      step = driver.act(envelope, {
        verdict: 'PASS', reviewer: corpusCase.config.reviewer, reviewDigest,
      });
      envelope = step.envelope;
      expect(step.status === 0 && envelope?.state === 'SEAL_REQUIRED',
        'attest_review não levou ao selo', JSON.stringify(envelope?.errors));
    }

    if (expect(envelope?.state === 'SEAL_REQUIRED', 'não chegou ao selo humano', envelope?.state)) {
      const sealed = await driver.seal();
      expect(sealed.status === 0, 'selo humano falhou', sealed.output.slice(0, 300));
    }

    step = driver.observe();
    envelope = step.envelope;
    expect(envelope?.state === 'IMPLEMENTING' && envelope?.action?.id === 'close',
      'pós-selo não projetou close', `${envelope?.state}/${envelope?.action?.id}`);

    const applyEdits = () => {
      for (const [path, content] of Object.entries(corpusCase.edits)) writeDeep(repo, path, content);
    };

    if (corpusCase.fault === 'failing-check') {
      applyEdits();
      const victim = Object.keys(corpusCase.edits).find((path) => path.endsWith('.mjs') && !path.endsWith('.test.mjs'));
      writeDeep(repo, victim, `${corpusCase.edits[victim]}\nthrow new Error('fault-injected');\n`);
      step = driver.act(envelope, {});
      faultRecovered = step.status !== 0
        && (step.envelope?.errors ?? []).some((error) => error.category === 'CHECK');
      expect(faultRecovered, 'check quebrado não voltou como erro CHECK',
        JSON.stringify(step.envelope?.errors));
      envelope = step.envelope;
    }

    applyEdits();
    step = driver.act(envelope, {});
    envelope = step.envelope;

    if (envelope?.state === 'DIFF_REVIEW_REQUIRED') {
      driver.humanActions += 1;
      step = driver.act(envelope, {
        verdict: 'PASS', reviewer: corpusCase.config.reviewer, reviewDigest,
      });
      envelope = step.envelope;
    }
    expect(step.status === 0, 'close recusado', JSON.stringify(envelope?.errors ?? step.stderr));

    step = driver.observe();
    envelope = step.envelope;
  } catch (error) {
    errors.push(`exceção do driver: ${error.message}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  const closed = errors.length === 0
    && envelope?.state === 'READY_TO_COMMIT'
    && envelope?.actor === 'done';
  const seedBytes = sumBytes(corpusCase.seed);
  const editBytes = sumBytes(corpusCase.edits);
  return {
    id: corpusCase.id,
    stratum: corpusCase.stratum,
    fault: corpusCase.fault ?? null,
    faultRecovered,
    closed,
    state: envelope?.state ?? null,
    turns: driver.turns,
    humanActions: driver.humanActions,
    protocolBytes: driver.protocolBytes,
    demandBytes: byteLen(corpusCase.demand),
    seedBytes,
    editBytes,
    // Piso grosseiro de tokens de uma rodada ao vivo: protocolo + leitura
    // da semente + escrita das edições, a ~4 bytes/token. Não inclui
    // raciocínio nem re-leituras do modelo (ver README.md).
    estLiveTokens: Math.ceil((driver.protocolBytes + seedBytes + editBytes) / 4),
    errors,
    ms: Date.now() - startedAt,
  };
}

export async function runCorpus(cases = CORPUS, jobs = 8) {
  // Pool com ordem preservada: casos são repos temporários independentes,
  // então paralelismo não muda resultados nem bytes — só o relógio.
  const results = new Array(cases.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(jobs, cases.length)) }, async () => {
    while (next < cases.length) {
      const index = next;
      next += 1;
      results[index] = await runCase(cases[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
};

export function summarize(results) {
  const byStratum = {};
  for (const stratum of STRATA) {
    const rows = results.filter((row) => row.stratum === stratum);
    if (rows.length) {
      byStratum[stratum] = {
        cases: rows.length,
        closed: rows.filter((row) => row.closed).length,
        meanTurns: +mean(rows.map((row) => row.turns)).toFixed(2),
        meanProtocolBytes: Math.round(mean(rows.map((row) => row.protocolBytes))),
      };
    }
  }
  const faults = results.filter((row) => row.fault);
  return {
    cases: results.length,
    closed: results.filter((row) => row.closed).length,
    closureRate: results.length
      ? +(results.filter((row) => row.closed).length / results.length).toFixed(4) : 0,
    meanTurns: +mean(results.map((row) => row.turns)).toFixed(2),
    medianTurns: median(results.map((row) => row.turns)),
    meanProtocolBytes: Math.round(mean(results.map((row) => row.protocolBytes))),
    medianProtocolBytes: median(results.map((row) => row.protocolBytes)),
    totalProtocolBytes: results.reduce((sum, row) => sum + row.protocolBytes, 0),
    totalEstLiveTokens: results.reduce((sum, row) => sum + row.estLiveTokens, 0),
    faults: faults.length,
    faultsRecovered: faults.filter((row) => row.faultRecovered).length,
    byStratum,
  };
}

function renderBaseline(results, summary) {
  const lines = [
    '# Corpus difícil — baseline mecânico (offline)',
    '',
    'Gerado por `node benchmarks/corpus/run_corpus.mjs --baseline`. Sem modelo',
    'ao vivo: decisão e edições são o oráculo roteirizado de `corpus.mjs`; o',
    'driver replaya observe/act com selo/review humanos simulados. Mede o',
    'custo de protocolo e a fechabilidade dos casos, não qualidade de modelo.',
    '',
    `- Casos: ${summary.cases} (${STRATA.length} estratos × 3)`,
    `- Fechamento: ${summary.closed}/${summary.cases}`,
    `- Turnos (comandos do modelo): média ${summary.meanTurns}, mediana ${summary.medianTurns}`,
    `- Bytes de protocolo: média ${summary.meanProtocolBytes} B, mediana ${summary.medianProtocolBytes} B, total ${summary.totalProtocolBytes} B`,
    `- Faults injetadas recuperadas: ${summary.faultsRecovered}/${summary.faults}`,
    `- Piso estimado de tokens de uma rodada ao vivo (1 braço): ${summary.totalEstLiveTokens} tokens`,
    '',
    '| Caso | Estrato | Fault | Fechou | Turnos | Humanos | Bytes protocolo |',
    '|---|---|---|---|---|---|---|',
    ...results.map((row) => `| ${row.id} | ${row.stratum} | ${row.fault ?? '—'} | ${row.closed ? 'sim' : 'NÃO'} | ${row.turns} | ${row.humanActions} | ${row.protocolBytes} |`),
    '',
    '| Estrato | Fechamento | Turnos médios | Bytes médios |',
    '|---|---|---|---|',
    ...Object.entries(summary.byStratum).map(([stratum, row]) => (
      `| ${stratum} | ${row.closed}/${row.cases} | ${row.meanTurns} | ${row.meanProtocolBytes} |`
    )),
    '',
  ];
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const problems = validateCorpus();
  if (problems.length > 0) {
    process.stderr.write(`Corpus inválido:\n${problems.map((p) => `- ${p}`).join('\n')}\n`);
    process.exitCode = 1;
    return;
  }
  let cases = CORPUS;
  const only = args[args.indexOf('--only') + 1];
  const stratum = args[args.indexOf('--stratum') + 1];
  if (args.includes('--only')) cases = cases.filter((c) => c.id === only);
  if (args.includes('--stratum')) cases = cases.filter((c) => c.stratum === stratum);
  if (cases.length === 0) {
    process.stderr.write('Nenhum caso selecionado.\n');
    process.exitCode = 1;
    return;
  }
  const jobs = args.includes('--jobs') ? Number(args[args.indexOf('--jobs') + 1]) : 8;
  const results = await runCorpus(cases, Number.isInteger(jobs) && jobs > 0 ? jobs : 8);
  const summary = summarize(results);
  if (args.includes('--baseline')) {
    if (cases.length !== CORPUS.length) {
      process.stderr.write('--baseline exige o corpus completo.\n');
      process.exitCode = 1;
      return;
    }
    writeFileSync(resolve(import.meta.dirname, 'BASELINE.md'), renderBaseline(results, summary));
  }
  if (args.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ summary, results }, null, 2)}\n`);
  } else {
    for (const row of results) {
      process.stdout.write(
        `${row.closed ? 'PASS' : 'FAIL'} ${row.id} turns=${row.turns} human=${row.humanActions} bytes=${row.protocolBytes}${row.errors.length ? ` errors=${JSON.stringify(row.errors)}` : ''}\n`,
      );
    }
    process.stdout.write(
      `\nFechamento ${summary.closed}/${summary.cases} · turnos médios ${summary.meanTurns} · bytes médios ${summary.meanProtocolBytes} · faults ${summary.faultsRecovered}/${summary.faults} · piso tokens ao vivo ${summary.totalEstLiveTokens}\n`,
    );
  }
  if (summary.closed !== summary.cases) process.exitCode = 1;
}

if (process.argv[1] === resolve(import.meta.filename)) {
  await main();
}
