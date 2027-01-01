import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { evaluateAmbiguity, normalizeDetectorUsage, summarizeHunterLedger } from './ambiguity_hunter.mjs';
import { loadArchitectureRules } from './architecture_rules.mjs';
import {
  approveBlueprintText, classifyCommitLayer, commitLayerAdvice,
  isArchitectureDraft, LOCAL_HOST_REL,
} from './commit_layers.mjs';
import { runHunterForDemand } from './compact_driver.mjs';
import { buildDetectorPreset, callDetectorPresetWithUsage } from './detector_preset.mjs';
import { runHarnessDoctor } from './doctor.mjs';
import { analyzeProjectForInit, writeInitArtifacts } from './project_onboarding.mjs';
import { resolveRuntimePaths } from './workspace_observer.mjs';

function fixture() {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-layers-'));
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src/app.ts'), 'export const x: number = 1;\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { typescript: '^5' } }));
  return repo;
}

test('planta nasce RASCUNHO marcado e regra de rascunho não vira lei', async () => {
  const repo = fixture();
  try {
    const plan = analyzeProjectForInit(repo, { env: {} });
    assert.equal(isArchitectureDraft(plan.architectureMarkdown), true);
    assert.match(plan.architectureMarkdown, /RASCUNHO.*não aprovada pelo dono/u);
    await writeInitArtifacts(repo, plan, {});
    const arch = readFileSync(join(repo, 'ARCHITECTURE.md'), 'utf8');
    assert.match(arch, /`PRODUCT-BOUNDARY` \[hard\]/u);
    // Rascunho: nenhuma regra cobrada, mesmo com [hard] no texto.
    assert.deepEqual(loadArchitectureRules(repo), []);
    const doctor = runHarnessDoctor(repo, { env: {}, isTty: true });
    assert.ok(doctor.checks.some((c) => c.code === 'DOCTOR_ARCHITECTURE_DRAFT' && c.status === 'warn'));
    // Dono aprova: marcador vira approved, banner sai, regra passa a valer.
    writeFileSync(join(repo, 'ARCHITECTURE.md'), approveBlueprintText(arch));
    const rules = loadArchitectureRules(repo);
    assert.ok(rules.some((r) => r.id === 'PRODUCT-BOUNDARY' && r.level === 'hard'));
    const agents = readFileSync(join(repo, 'AGENTS.md'), 'utf8');
    assert.match(agents, /blueprint-status=draft/u);
    assert.doesNotMatch(approveBlueprintText(agents), /blueprint-status=draft/u);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('sugestão de commit da planta só após aprovação (inclusive parcial)', () => {
  const created = ['.harness/config/project.json', 'ARCHITECTURE.md', 'AGENTS.md', '.gitignore', 'node_modules/@farifran/aegis/package.json', LOCAL_HOST_REL];
  const draft = commitLayerAdvice({ created, draftFiles: ['ARCHITECTURE.md', 'AGENTS.md'] });
  assert.deepEqual(draft.commitNow, ['.harness/config/project.json', '.gitignore']);
  assert.deepEqual(draft.waitApproval, ['ARCHITECTURE.md', 'AGENTS.md']);
  const partial = commitLayerAdvice({ created, draftFiles: ['AGENTS.md'] });
  assert.ok(partial.commitNow.includes('ARCHITECTURE.md'));
  assert.deepEqual(partial.waitApproval, ['AGENTS.md']);
  const approved = commitLayerAdvice({ created, draftFiles: [] });
  assert.ok(approved.commitNow.includes('ARCHITECTURE.md') && approved.commitNow.includes('AGENTS.md'));
  for (const advice of [draft, partial, approved]) {
    assert.ok(!advice.commitNow.some((rel) => rel.startsWith('node_modules') || rel === LOCAL_HOST_REL));
    assert.ok(advice.neverCommit.includes('node_modules'));
    assert.ok(advice.neverCommit.includes(LOCAL_HOST_REL));
  }
  assert.equal(classifyCommitLayer('node_modules/x/index.js'), 'tool');
  assert.equal(classifyCommitLayer('.harness/runtime/contract.json'), 'machine-local');
  assert.equal(classifyCommitLayer('.harness/local.env'), 'machine-local');
  // Adaptador do host: fora da sugestão de commit, regenerado por casa.
  const withAdapter = commitLayerAdvice({ created: ['.claude/settings.json', '.gitignore'], draftFiles: [] });
  assert.deepEqual(withAdapter.hostLocal, ['.claude/settings.json']);
  assert.deepEqual(withAdapter.commitNow, ['.gitignore']);
});

test('diabo: local.json symlink aborta antes de escrever; negação no .gitignore é detectada', async () => {
  const repo = fixture();
  const outside = mkdtempSync(resolve(tmpdir(), 'aegis-layers-out-'));
  try {
    mkdirSync(join(repo, '.harness'), { recursive: true });
    writeFileSync(join(outside, 'alvo.json'), '{}\n');
    symlinkSync(join(outside, 'alvo.json'), join(repo, LOCAL_HOST_REL));
    await assert.rejects(
      writeInitArtifacts(repo, analyzeProjectForInit(repo, { env: {} }), {}),
      /unsafe_init_symlink/u,
    );
    assert.equal(existsSync(join(repo, 'ARCHITECTURE.md')), false);
    assert.equal(readFileSync(join(outside, 'alvo.json'), 'utf8'), '{}\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }

  const repo2 = fixture();
  try {
    await writeInitArtifacts(repo2, analyzeProjectForInit(repo2, { env: {} }), {});
    const gitignore = readFileSync(join(repo2, '.gitignore'), 'utf8');
    writeFileSync(join(repo2, '.gitignore'), `${gitignore}!.harness/local.json\n`);
    const doctor = runHarnessDoctor(repo2, { env: {}, isTty: true });
    const check = doctor.checks.find((c) => c.id === 'commit_layers');
    assert.equal(check?.code, 'DOCTOR_COMMIT_LAYERS_GITIGNORE');
    assert.match(check?.message ?? '', /\.harness\/local\.json/u);
  } finally { rmSync(repo2, { recursive: true, force: true }); }
});

test('host local fica ignorado nesta máquina, sem chave nem caminho', async () => {
  const repo = fixture();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    mkdirSync(join(repo, '.opencode'), { recursive: true });
    const plan = analyzeProjectForInit(repo, { env: { OPENCODE: '1', OPENCODE_API_KEY: 'segredo-que-nao-vaza' } });
    assert.equal(plan.ide.name, 'opencode');
    const result = await writeInitArtifacts(repo, plan, {});
    assert.deepEqual(result.localOnly, [LOCAL_HOST_REL]);
    assert.ok(!result.created.includes(LOCAL_HOST_REL));
    const local = readFileSync(join(repo, LOCAL_HOST_REL), 'utf8');
    assert.equal(JSON.parse(local).host, 'opencode');
    assert.doesNotMatch(local, /segredo-que-nao-vaza/u);
    assert.doesNotMatch(local, new RegExp(repo.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
    const gitignore = readFileSync(join(repo, '.gitignore'), 'utf8');
    for (const line of ['.harness/runtime/', '.harness/local.json', '.harness/local.env', '.harness/config/local.json', 'node_modules']) {
      assert.ok(gitignore.split('\n').includes(line), `faltou ${line} no .gitignore`);
    }
    // Git confirma: arquivo local ignorado, fora do status.
    execFileSync('git', ['check-ignore', '-q', LOCAL_HOST_REL], { cwd: repo });
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    assert.doesNotMatch(status, /local\.json/u);
    // Idempotente: segundo init não recria nada commitável.
    const second = await writeInitArtifacts(repo, analyzeProjectForInit(repo, { env: { OPENCODE: '1' } }), {});
    assert.deepEqual(second.created, []);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('host ambíguo pergunta com opções e não chuta; sinais confiáveis ampliam', () => {
  const repo = fixture();
  try {
    mkdirSync(join(repo, '.opencode'), { recursive: true });
    const ambiguous = analyzeProjectForInit(repo, { env: { CLAUDECODE: '1' } });
    assert.equal(ambiguous.ide.name, null);
    assert.equal(ambiguous.ide.ambiguous, true);
    assert.deepEqual(ambiguous.ide.candidates, ['opencode', 'claude']);
    assert.match(ambiguous.ide.question?.question ?? '', /Qual ambiente agêntico/u);
    assert.deepEqual(ambiguous.ide.question?.options.map((o) => o.ide), ['opencode', 'claude', 'muse', 'antigravity', 'codex', 'cursor', 'other', 'none']);
    assert.ok(ambiguous.ide.question?.options.every((o) => /init --ide [\w:<>-]+ --yes/u.test(o.command)));
    assert.equal(ambiguous.ide.adapter, null);
  } finally { rmSync(repo, { recursive: true, force: true }); }

  const weak = fixture();
  try {
    mkdirSync(join(weak, '.agents'), { recursive: true });
    const plan = analyzeProjectForInit(weak, { env: {} });
    // .agents/ genérico sozinho não prova Antigravity: pergunta, não instala.
    assert.equal(plan.ide.name, null);
    assert.equal(plan.ide.ambiguous, true);
    assert.deepEqual(plan.ide.candidates, ['antigravity']);
  } finally { rmSync(weak, { recursive: true, force: true }); }

  const codex = fixture();
  try {
    assert.equal(analyzeProjectForInit(codex, { env: { CODEX_THREAD_ID: 't1' } }).ide.name, 'codex');
    // CODEX_HOME é só onde a config mora: não prova host rodando.
    assert.equal(analyzeProjectForInit(codex, { env: { CODEX_HOME: '/home/x/.codex' } }).ide.name, null);
    assert.equal(analyzeProjectForInit(codex, { env: { ANTIGRAVITY_CONVERSATION_ID: 'c1' } }).ide.name, 'antigravity');
  } finally { rmSync(codex, { recursive: true, force: true }); }
});

test('custo do Detector: usage do provider registrado, ausente honesto', async () => {
  const withUsage = await evaluateAmbiguity({
    demand: 'ordenar', draft: {},
    callHunter: async () => ({
      content: '{"questions":[]}',
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost: 0.0012, currency: 'usd' },
    }),
  });
  assert.equal(withUsage.ledger.usageSource, 'provider');
  assert.equal(withUsage.ledger?.usage?.totalTokens, 120);
  assert.deepEqual(withUsage.ledger.cost, { amount: 0.0012, currency: 'USD' });
  assert.match(summarizeHunterLedger(withUsage), /tokens=120.*cost=0\.0012 USD/u);

  const absent = await evaluateAmbiguity({
    demand: 'ordenar', draft: {}, callHunter: async () => '{"questions":[]}',
  });
  assert.equal(absent.ledger.usage, null);
  assert.equal(absent.ledger.cost, null);
  assert.equal(absent.ledger.usageSource, 'absent');
  assert.match(summarizeHunterLedger(absent), /usage=absent cost=absent/u);

  // Usage inválido/negativo não vira número inventado.
  assert.equal(normalizeDetectorUsage({ prompt_tokens: -5, cost: Number.NaN }), null);
  assert.equal(normalizeDetectorUsage(null), null);
  const partial = normalizeDetectorUsage({ input_tokens: 10, output_tokens: 5 });
  assert.equal(partial?.totalTokens, 15);
  assert.equal(partial?.cost, null);
});

test('preset devolve usage e ledger em disco registra o custo', async () => {
  const config = buildDetectorPreset({ model: 'det', robotModel: 'rob', baseUrl: 'https://api.exemplo.test/v1' });
  const { content, usage } = await callDetectorPresetWithUsage(config, [{ role: 'user', content: 'oi' }], {
    env: { OPENAI_API_KEY: 'segredo-teste' },
    fetchImpl: /** @type {typeof fetch} */ (/** @type {unknown} */ (async () => ({
      ok: true,
      text: async () => JSON.stringify({
        choices: [{ message: { content: '{"questions":[]}' } }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      }),
    }))),
  });
  assert.equal(content, '{"questions":[]}');
  assert.equal(usage.total_tokens, 10);

  const repo = fixture();
  try {
    mkdirSync(join(repo, '.harness/runtime'), { recursive: true });
    const paths = resolveRuntimePaths(repo);
    const r = await runHunterForDemand({
      paths, demand: 'ordenar lista',
      config: { enabled: true, command: ['node'], model: 'h', robotModel: 'r', maxQuestions: 2, timeoutMs: 5000 },
      callHunter: async () => ({ content: '{"questions":[]}', usage: { prompt_tokens: 7, completion_tokens: 3, cost: 0.0004 } }),
    });
    assert.equal(r.ledger?.usage?.totalTokens, 10);
    const ledger = JSON.parse(readFileSync(join(repo, '.harness/runtime/hunter-ledger.json'), 'utf8'));
    assert.equal(ledger.usageSource, 'provider');
    assert.deepEqual(ledger.cost, { amount: 0.0004, currency: null });
    assert.match(ledger.summary, /moeda não informada/u);
    assert.equal(existsSync(join(repo, '.harness/runtime/hunter-ledger.json')), true);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('doctor: arquivo local rastreado falha, .gitignore não desrastreia', async () => {
  const repo = fixture();
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await writeInitArtifacts(repo, analyzeProjectForInit(repo, { env: {} }), {});
    execFileSync('git', ['add', '-f', LOCAL_HOST_REL], { cwd: repo });
    const doctor = runHarnessDoctor(repo, { env: {}, isTty: true });
    const check = doctor.checks.find((c) => c.id === 'commit_layers');
    assert.equal(check?.code, 'DOCTOR_COMMIT_LAYERS_TRACKED_LOCAL');
    assert.equal(check?.status, 'fail');
    assert.match(check?.fixHint ?? '', /git rm -r --cached/u);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
