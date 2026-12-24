import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { BRIEF_JSON_BYTE_LIMIT, buildDemandBrief, projectBriefJson, renderBriefMarkdown } from '../../../lib/brief_renderer.mjs';
import { injectBrief } from '../../../lib/brief_injection.mjs';
import { buildProtocolEnvelope } from '../../../lib/flow_control.mjs';
import { applyMcpPlan, planMcpInstall } from '../../../lib/mcp_installer.mjs';
import { writeInitArtifacts } from '../../../lib/project_onboarding.mjs';
import { CONTRACT_ERROR_CATALOG } from '../../../lib/protocol_manifest.mjs';
import { collectReviewDeltaPacket } from '../../../lib/review_delta.mjs';
import { readSafeUtf8Text } from '../../../lib/safe_fs.mjs';
import { resolveDiscoveryScope } from '../../../lib/source_evidence.mjs';
import { observeWorkspace } from '../../../lib/workspace_observer.mjs';
import { humanEnvFor, initGitRepo, rootDir } from '../_helpers.mjs';

function tempDir(prefix) {
  return mkdtempSync(resolve(tmpdir(), prefix));
}

function writeDeep(base, rel, content) {
  const abs = resolve(base, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  return abs;
}

function cli(repo, args, input = null) {
  const result = spawnSync(process.execPath, [resolve(rootDir, 'lib/aegis_cli.mjs'), ...args], {
    cwd: repo, env: humanEnvFor(repo), encoding: 'utf8', input,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function protocolSnapshot({ state = 'IMPLEMENTING', kind = 'record_diff_review', treeSha = 'a'.repeat(40) } = {}) {
  return {
    state,
    nextAction: { kind, command: null, reason: null },
    allowedWrites: [],
    contract: {
      present: true, semanticDigest: 'd'.repeat(64), risk: 'high', authorizedPaths: ['src/calc.mjs'],
    },
    trust: { mechanical: { treeSha } },
  };
}

test('batch3 B1: revisão vincula contexto (treeSha/reviewer/stage) e kind desconhecido nunca é done', () => {
  const base = buildProtocolEnvelope({ snapshot: protocolSnapshot(), reviewerId: 'rev-1' });
  assert.equal(base.action.id, 'attest_diff_review');
  assert.equal(base.action.context.stage, 'S4.2');
  const otherTree = buildProtocolEnvelope({
    snapshot: protocolSnapshot({ treeSha: 'b'.repeat(40) }), reviewerId: 'rev-1',
  });
  assert.notEqual(otherTree.revision, base.revision, 'treeSha diferente invalida a revisão');
  const otherReviewer = buildProtocolEnvelope({ snapshot: protocolSnapshot(), reviewerId: 'rev-2' });
  assert.notEqual(otherReviewer.revision, base.revision, 'reviewer diferente invalida a revisão');
  const stage41 = buildProtocolEnvelope({
    snapshot: protocolSnapshot({ kind: 'record_review' }), reviewerId: 'rev-1',
  });
  assert.equal(stage41.action.context.stage, 'S4.1');
  assert.notEqual(stage41.revision, base.revision, 'stage diferente invalida a revisão');

  for (const snapshot of [
    protocolSnapshot({ kind: 'kind_inventado' }),
    protocolSnapshot({ kind: null }),
    protocolSnapshot({ state: 'IMPLEMENTING', kind: 'complete' }),
  ]) {
    const envelope = buildProtocolEnvelope({ snapshot, reviewerId: 'rev-1' });
    assert.notEqual(envelope.actor, 'done');
    assert.equal(envelope.action, null);
    assert.equal(envelope.errors[0].code, 'STATE_ACTION_UNKNOWN');
    assert.equal(envelope.errors[0].retryable, false);
    assert.equal(envelope.errors[0].fix.action, undefined);
  }
  const done = buildProtocolEnvelope({
    snapshot: protocolSnapshot({ state: 'READY_TO_COMMIT', kind: 'complete' }), reviewerId: 'rev-1',
  });
  assert.equal(done.actor, 'done');
  assert.deepEqual(done.errors, []);
});

test('batch3 B10: fix.action igual à ação do envelope ou omitido; STATE/INPUT não-retryable; catálogo via act', () => {
  const envelope = buildProtocolEnvelope({
    snapshot: protocolSnapshot({ state: 'BRIEF_READY', kind: 'write_contract' }),
    errors: [
      { code: 'REVIEWER_NOT_CONFIGURED' },
      { code: 'STATE_STALE' },
      { code: 'INPUT_FIELD_INVALID', field: '/payload' },
      { code: 'CONTRACT_INVALID' },
    ],
    reviewerId: 'rev-1',
  });
  assert.equal(envelope.action.id, 'submit_decision');
  for (const error of envelope.errors) {
    assert.ok(error.fix.action === undefined || error.fix.action === envelope.action.id, JSON.stringify(error));
  }
  assert.equal(envelope.errors[0].fix.kind, 'human_config');
  assert.equal(envelope.errors[0].fix.action, undefined);
  assert.equal(envelope.errors[1].retryable, false);
  assert.equal(envelope.errors[2].retryable, false);
  assert.equal(envelope.errors[3].retryable, true, 'erro de contrato corrigível segue retryable');

  for (const code of ['DIFF_REVIEW_REQUIRED', 'CONTRACT_MISSING', 'CONTRACT_EMPTY', 'CONTRACT_REVIEW_REQUIRED']) {
    const hint = CONTRACT_ERROR_CATALOG.get(code).defaultAction();
    assert.ok(hint.includes('via act'), `${code}: ${hint}`);
    assert.equal(hint.includes('record-review'), false, `${code}: ${hint}`);
  }
});

function briefReadyRepo(prefix) {
  const repo = tempDir(prefix);
  writeDeep(repo, '.harness/config/project.json', `${JSON.stringify({ sourceRoots: ['src'] })}\n`);
  writeDeep(repo, 'src/calc.mjs', 'export function add(a, b) { return a + b; }\n');
  writeDeep(repo, 'src/calc.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\ntest('soma', () => { assert.equal(add(2, 3), 5); });\n");
  initGitRepo(repo);
  writeDeep(repo, '.harness/runtime/brief.md', '# brief\n');
  return repo;
}

test('batch3 B11: act tem teto de stdin, valida forma do pedido/payload e erro interno vira envelope', () => {
  const repo = briefReadyRepo('aegis-batch3-act-');
  try {
    const observed = JSON.parse(cli(repo, ['observe']).stdout);
    assert.equal(observed.action.id, 'submit_decision');
    const act = (input) => {
      const result = cli(repo, ['act'], typeof input === 'string' ? input : JSON.stringify(input));
      return { status: result.status, envelope: JSON.parse(result.stdout) };
    };

    const tooLarge = act(JSON.stringify({
      action: observed.action.id, revision: observed.revision,
      payload: { scope: ['x'.repeat(300_000)], authorizedFiles: ['src/calc.mjs'], scenarios: [] },
    }));
    assert.equal(tooLarge.status, 1);
    assert.equal(tooLarge.envelope.errors[0].code, 'INPUT_TOO_LARGE');
    assert.equal(tooLarge.envelope.errors[0].retryable, false);

    for (const [request, field] of [
      [[], '/'],
      [{ action: 42, revision: observed.revision, payload: {} }, '/action'],
      [{ action: observed.action.id, revision: 42, payload: {} }, '/revision'],
      [{ action: observed.action.id, revision: observed.revision, payload: [], extra: 1 }, '/extra'],
      [{ action: observed.action.id, revision: observed.revision, payload: [] }, '/payload'],
      [{ action: observed.action.id, revision: observed.revision, payload: { scope: 'x', authorizedFiles: [], scenarios: [] } }, '/payload/authorizedFiles'],
      [{
        action: observed.action.id, revision: observed.revision,
        payload: { scope: ['s'], authorizedFiles: ['src/calc.mjs'], scenarios: [['main', 'a', 'b', 'c', 'd'], ['failure', 'a', 'b', 'c', 'd']], surpresa: true },
      }, '/payload/surpresa'],
    ]) {
      const result = act(request);
      assert.equal(result.status, 1, JSON.stringify(request).slice(0, 80));
      assert.equal(result.envelope.errors[0].code, 'INPUT_FIELD_INVALID');
      assert.equal(result.envelope.errors[0].field, field);
      assert.equal(result.envelope.errors[0].retryable, false);
    }

    const invalidJson = act('{"action":');
    assert.equal(invalidJson.envelope.errors[0].code, 'INPUT_INVALID_JSON');

    // Handler lança (decision.json é symlink inseguro): envelope INTERNAL,
    // sem stack, e o alvo do link intacto.
    const sentinel = writeDeep(repo, 'sentinel-decision.txt', 'SENTINELA\n');
    symlinkSync(sentinel, resolve(repo, '.harness/runtime/decision.json'));
    const internal = act({
      action: observed.action.id, revision: observed.revision,
      payload: {
        scope: ['Ajustar add em src/calc.mjs.'],
        authorizedFiles: ['src/calc.mjs', 'src/calc.test.mjs'],
        scenarios: [
          ['main', 'soma', 'dois inteiros', 'add é chamado', 'retorna a soma'],
          ['boundary', 'zero', 'inteiro e zero', 'add é chamado', 'retorna o inteiro'],
        ],
      },
    });
    assert.equal(internal.status, 1);
    assert.equal(internal.envelope.errors[0].code, 'INTERNAL');
    assert.equal(internal.envelope.errors[0].retryable, false);
    assert.equal(internal.envelope.action.id, 'submit_decision');
    assert.equal(readFileSync(sentinel, 'utf8'), 'SENTINELA\n');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch3 B11: decision.json existente só é sobrescrito depois da validação', () => {
  const repo = briefReadyRepo('aegis-batch3-decision-');
  try {
    const draft = '{"rascunho":"do usuário"}\n';
    writeDeep(repo, '.harness/runtime/decision.json', draft);
    const observed = JSON.parse(cli(repo, ['observe']).stdout);
    const decision = (authorizedFiles) => ({
      scope: ['Ajustar add em src/calc.mjs.'],
      authorizedFiles,
      scenarios: [
        ['main', 'soma', 'dois inteiros', 'add é chamado', 'retorna a soma'],
        ['boundary', 'zero', 'inteiro e zero', 'add é chamado', 'retorna o inteiro'],
      ],
    });
    const act = (payload) => {
      const result = cli(repo, ['act'], JSON.stringify({
        action: observed.action.id, revision: observed.revision, payload,
      }));
      return { status: result.status, envelope: JSON.parse(result.stdout) };
    };
    const invalid = act(decision(['README.md']));
    assert.equal(invalid.status, 1);
    assert.equal(readFileSync(resolve(repo, '.harness/runtime/decision.json'), 'utf8'), draft,
      'payload inválido não destrói o rascunho');
    const valid = act(decision(['src/calc.mjs', 'src/calc.test.mjs']));
    assert.equal(valid.status, 0, JSON.stringify(valid.envelope));
    assert.equal(existsSync(resolve(repo, '.harness/runtime/decision.json')), false,
      'decisão válida é aplicada e consumida como antes');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch3 B3: init --force mescla adaptador JSON, faz backup de shim e append falha fechado', async () => {
  const repo = tempDir('aegis-batch3-init-');
  try {
    const userSettings = {
      theme: 'dark',
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'meu-hook', timeout: 5 }] },
          { matcher: 'Edit', hooks: [{ type: 'command', command: 'node ./node_modules/@farifran/aegis/.agents/aegis_hook.mjs', timeout: 99 }] },
        ],
        Notification: [{ hooks: [{ type: 'command', command: 'aviso' }] }],
      },
    };
    writeDeep(repo, '.claude/settings.json', `${JSON.stringify(userSettings, null, 2)}\n`);
    writeDeep(repo, '.harness/config/project.json', '{"velho":true}\n');
    const plan = {
      projectConfig: { sourceRoots: ['src'] },
      architectureMarkdown: '# Arquitetura\n',
      ide: { adapter: 'claude-hooks' },
    };
    const written = await writeInitArtifacts(repo, plan, { force: true });
    const settings = JSON.parse(readFileSync(resolve(repo, '.claude/settings.json'), 'utf8'));
    assert.equal(settings.theme, 'dark');
    assert.deepEqual(settings.hooks.Notification, userSettings.hooks.Notification);
    const commands = settings.hooks.PreToolUse.flatMap((e) => e.hooks.map((h) => h.command));
    assert.ok(commands.includes('meu-hook'), 'hook do usuário preservado na mescla');
    assert.equal(commands.filter((c) => c.includes('aegis_hook')).length, 1, 'hook aegis substituído, não duplicado');
    assert.ok(settings.hooks.Stop, 'eventos gerados presentes');
    assert.equal(written.backups.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(resolve(repo, written.backups[0]), 'utf8')), userSettings);
    assert.deepEqual(JSON.parse(readFileSync(resolve(repo, '.harness/config/project.json'), 'utf8')), { sourceRoots: ['src'] });

    // Shim não-JSON existente: backup antes de substituir no --force.
    writeDeep(repo, '.opencode/plugins/aegis-brief.js', '// plugin do usuário\n');
    const shimPlan = { ...plan, ide: { adapter: 'opencode-plugin' } };
    const shimWritten = await writeInitArtifacts(repo, shimPlan, { force: true });
    assert.equal(shimWritten.backups.length, 1);
    assert.equal(readFileSync(resolve(repo, shimWritten.backups[0]), 'utf8'), '// plugin do usuário\n');
    assert.match(readFileSync(resolve(repo, '.opencode/plugins/aegis-brief.js'), 'utf8'), /Shim gerado/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  for (const [rel, content, status] of [
    ['AGENTS.md', Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]), 'INVALID_UTF8'],
    ['.gitignore', 'x'.repeat(1_100_000), 'TOO_LARGE'],
  ]) {
    const badRepo = tempDir('aegis-batch3-append-');
    try {
      writeDeep(badRepo, rel, content);
      const before = readFileSync(resolve(badRepo, rel));
      await assert.rejects(
        writeInitArtifacts(badRepo, {
          projectConfig: { sourceRoots: ['src'] }, architectureMarkdown: '# A\n', ide: { adapter: null },
        }, { force: true }),
        new RegExp(`init_append_unreadable:${rel.replace('.', '\\.')}:${status}`),
      );
      assert.deepEqual(readFileSync(resolve(badRepo, rel)), before, `${rel} intacto`);
      assert.equal(existsSync(resolve(badRepo, '.harness/config/project.json')), false,
        'preflight aborta antes de escrever qualquer artefato');
    } finally {
      rmSync(badRepo, { recursive: true, force: true });
    }
  }

  const utfRepo = tempDir('aegis-batch3-utf8-');
  try {
    writeDeep(utfRepo, 'x.txt', Buffer.from([0xff, 0x41]));
    assert.equal(readSafeUtf8Text(resolve(utfRepo, 'x.txt'), { repositoryRoot: utfRepo }).status, 'INVALID_UTF8');
  } finally {
    rmSync(utfRepo, { recursive: true, force: true });
  }
});

function briefRepo(prefix) {
  const repo = tempDir(prefix);
  writeDeep(repo, '.harness/config/project.json', `${JSON.stringify({ sourceRoots: ['src'] })}\n`);
  writeDeep(repo, 'src/calc.ts', 'export function add(a: number, b: number): number { return a + b; }\n');
  writeDeep(repo, 'src/auth/secret.ts', 'export function secret(value: any): any { try { return value; } catch {} return null; }\n');
  initGitRepo(repo);
  return repo;
}

test('batch3 B6: brief.md limita header e brief.json projeta top-N com omissões sob o teto', () => {
  const repo = briefRepo('aegis-batch3-brief-');
  try {
    const brief = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Ajustar add para negativos',
      workspaceObservation: observeWorkspace(repo),
    });
    const hostile = {
      ...brief,
      intent: `Ajustar add ${'x'.repeat(20_000)}`,
      sourceRef: 'origem/'.repeat(2_000),
      dirtyOutsideProduct: Array.from({ length: 10 }, (_, i) => `docs/${'p'.repeat(2_000)}-${i}.md`),
      coverage: { ...brief.coverage, discoveryRoot: 'raiz/'.repeat(2_000) },
    };
    const markdown = renderBriefMarkdown(hostile);
    assert.ok(Buffer.byteLength(markdown, 'utf8') <= 8_192, `brief.md ${Buffer.byteLength(markdown, 'utf8')} B`);

    assert.deepEqual(projectBriefJson(brief), JSON.parse(JSON.stringify(brief)),
      'brief pequeno passa intacto, sem campo truncation');
    const huge = {
      ...brief,
      intent: 'y'.repeat(20_000),
      coverage: {
        ...brief.coverage,
        observedTextPaths: Array.from({ length: 500 }, (_, i) => `src/arquivo-${i}.ts`),
        observedTextFileCount: 500,
        pathsWithoutExcerpt: Array.from({ length: 500 }, (_, i) => `src/fora-${i}.ts`),
        lineCounts: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`src/arquivo-${i}.ts`, i])),
      },
      topography: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`src/topo-${i}.ts`, ['a', 'b']])),
      sourceEvidence: [{
        path: 'src/calc.ts', startLine: 1, endLine: 999, truncated: false, selection: 'full',
        content: 'z'.repeat(100_000),
      }],
    };
    const projected = projectBriefJson(huge);
    const bytes = Buffer.byteLength(`${JSON.stringify(projected)}\n`, 'utf8');
    assert.ok(bytes <= BRIEF_JSON_BYTE_LIMIT, `brief.json ${bytes} B > ${BRIEF_JSON_BYTE_LIMIT}`);
    assert.equal(projected.truncation.byteLimit, BRIEF_JSON_BYTE_LIMIT);
    assert.equal(projected.truncation.counts['coverage.observedTextPaths'], 500);
    assert.ok(projected.truncation.omitted['coverage.observedTextPaths'] > 0);
    assert.ok(projected.coverage.observedTextPaths.length <= 50);
    assert.equal(projected.coverage.observedTextFileCount, 500, 'contagem total preservada');
    assert.equal(projected.sourceEvidence[0].content, undefined, 'projeção não empurra conteúdo');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch3 B7: exclusões filtram cobertura/scans/delta e cláusula não vira alvo de subdiretório', () => {
  const scope = resolveDiscoveryScope(
    [{ path: 'src/auth/secret.ts' }, { path: 'src/calc.ts' }],
    'Corrigir add. Não mexer em src/auth/secret.ts',
    null,
    ['src'],
  );
  assert.deepEqual(scope.excludedFilePaths, ['src/auth/secret.ts']);
  assert.equal(scope.targetDirs.has('auth'), false, 'subdir só citado na exclusão não é alvo');
  assert.equal([...scope.targetPrefixes].some((p) => p.includes('auth')), false);

  const repo = briefRepo('aegis-batch3-excluded-');
  try {
    const brief = buildDemandBrief({
      repositoryRoot: repo,
      intent: 'Remover any explícito de calc. Não mexer em src/auth/secret.ts',
      workspaceObservation: observeWorkspace(repo),
    });
    assert.deepEqual(brief.excludedPaths, ['src/auth/secret.ts']);
    assert.equal(brief.coverage.observedTextPaths.includes('src/auth/secret.ts'), false);
    assert.equal(brief.coverage.observedTextFileCount, brief.coverage.observedTextPaths.length);
    assert.equal(brief.coverage.excerptedPaths.includes('src/auth/secret.ts'), false);
    assert.equal(brief.coverage.pathsWithoutExcerpt.includes('src/auth/secret.ts'), false);
    for (const scan of brief.structuralScans) {
      const scanned = [...scan.production, ...scan.tests].map((e) => e.path);
      assert.equal(scanned.includes('src/auth/secret.ts'), false, `scan ${scan.id} vazou excluído`);
    }
    assert.equal(brief.dirtyOutsideProduct.includes('src/auth/secret.ts'), false);

    // Delta do reviewer: excluído fora de changed/untracked e dos totais.
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
    writeDeep(repo, 'src/calc.ts', 'export function add(a: number, b: number): number { return a + b + 0; }\n');
    writeDeep(repo, 'src/auth/secret.ts', 'export function secret(value: any): any { return value; }\n');
    writeDeep(repo, 'src/novo.ts', 'export const novo = 1;\n');
    const delta = collectReviewDeltaPacket({
      repositoryRoot: repo, baseCommitSha: head, excludedPaths: ['src/auth/secret.ts', 'src/novo.ts'],
    });
    assert.deepEqual(delta.changedFiles.map((f) => f.path), ['src/calc.ts']);
    assert.deepEqual(delta.untrackedFiles, []);
    assert.equal(delta.totals.files, 1);
    assert.equal(delta.totals.trackedFiles, 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch3 B8: dedupe de injeção vincula snapshot/existência, checa contract.json e recupera corrompido', () => {
  const repo = tempDir('aegis-batch3-inject-');
  try {
    writeDeep(repo, '.harness/config/project.json', `${JSON.stringify({ sourceRoots: ['src'] })}\n`);
    writeDeep(repo, 'src/billing_discount.mjs', 'export function calculateBillingDiscount(v) { return v; }\n');
    initGitRepo(repo);
    const prompt = 'ajustar calculateBillingDiscount para validar taxa negativa';
    const dedupePath = resolve(repo, '.harness/runtime/brief-injected.json');
    const briefPath = resolve(repo, '.harness/runtime/brief.md');

    assert.ok(injectBrief(repo, prompt)?.includes('billing_discount'));
    const record = JSON.parse(readFileSync(dedupePath, 'utf8'));
    assert.match(record.hash, /^[0-9a-f]{64}$/u);
    assert.match(record.sourceSnapshotDigest, /^[0-9a-f]{64}$/u);
    assert.equal(injectBrief(repo, prompt), null, 'mesmo prompt + mesmo snapshot deduplica');

    rmSync(briefPath);
    assert.ok(injectBrief(repo, prompt), 'brief.md ausente regenera apesar do dedupe');
    assert.equal(injectBrief(repo, prompt), null);

    writeDeep(repo, 'src/billing_discount.mjs', 'export function calculateBillingDiscount(v) { return v * 2; }\n');
    assert.ok(injectBrief(repo, prompt), 'snapshot de fonte mudou: regenera');
    assert.equal(injectBrief(repo, prompt), null);

    for (const corrupt of ['{json quebrado', '"só uma string"', '{"hash":42}']) {
      writeFileSync(dedupePath, corrupt);
      assert.ok(injectBrief(repo, prompt), `dedupe corrompido recupera: ${corrupt}`);
      assert.match(JSON.parse(readFileSync(dedupePath, 'utf8')).hash, /^[0-9a-f]{64}$/u);
    }
    writeFileSync(dedupePath, Buffer.from([0xff, 0xfe, 0x7b]));
    assert.ok(injectBrief(repo, prompt), 'dedupe não-UTF8 recupera');

    writeDeep(repo, '.harness/runtime/contract.json', '{}\n');
    assert.equal(injectBrief(repo, 'outra demanda qualquer sobre desconto'), null,
      'contract.json ativo bloqueia injeção');
    rmSync(resolve(repo, '.harness/runtime/contract.json'));
    writeDeep(repo, '.harness/runtime/contract.md', '# contrato\n');
    assert.ok(injectBrief(repo, 'outra demanda qualquer sobre desconto'),
      'contract.md sozinho é render, não bloqueia injeção');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('batch3 B9: MCP recusa container não-objeto/symlink, preserva subseções TOML/modo e revalida apply', () => {
  const home = tempDir('aegis-batch3-mcp-home-');
  const projectRoot = tempDir('aegis-batch3-mcp-proj-');
  const command = ['node', '/opt/aegis/bin/aegis_mcp.mjs'];
  try {
    const opencode = writeDeep(home, '.config/opencode/opencode.json', '{"theme":"dark","mcp":[]}\n');
    assert.throws(
      () => planMcpInstall({ home, projectRoot, ides: ['opencode'], command }),
      /mcp_config_invalid_container/u,
    );
    assert.equal(readFileSync(opencode, 'utf8'), '{"theme":"dark","mcp":[]}\n');
    writeFileSync(opencode, '{"mcp":"texto"}\n');
    assert.throws(
      () => planMcpInstall({ home, projectRoot, ides: ['opencode'], command }),
      /mcp_config_invalid_container/u,
    );

    const codex = writeDeep(home, '.codex/config.toml', [
      'model = "gpt-x"', '',
      '[mcp_servers.aegis]', 'command = "velho"', 'args = []', 'startup_timeout_sec = 5', '',
      '[mcp_servers.aegis.env]', 'FOO = "bar"', '',
      '[mcp_servers.outro]', 'command = "x"', '',
    ].join('\n'));
    chmodSync(codex, 0o640);
    const [applied] = applyMcpPlan(planMcpInstall({ home, projectRoot, ides: ['codex'], command }));
    assert.equal(applied.action, 'update');
    const toml = readFileSync(codex, 'utf8');
    assert.match(toml, /\[mcp_servers\.aegis\.env\]\nFOO = "bar"/u, 'subseção preservada');
    assert.match(toml, /startup_timeout_sec = 5/u, 'chave extra da seção preservada');
    assert.match(toml, /\[mcp_servers\.outro\]/u);
    assert.equal(statSync(codex).mode & 0o777, 0o640, 'modo preservado');
    assert.equal(statSync(applied.backup).mode & 0o777, 0o640, 'backup com mesmo modo');
    assert.equal(planMcpInstall({ home, projectRoot, ides: ['codex'], command })[0].action, 'unchanged');

    applyMcpPlan(planMcpInstall({ home, projectRoot, ides: ['codex'], command, uninstall: true }));
    const afterUninstall = readFileSync(codex, 'utf8');
    assert.equal(afterUninstall.includes('mcp_servers.aegis'), false, 'uninstall remove seção e subseções');
    assert.match(afterUninstall, /mcp_servers\.outro/u);

    writeFileSync(codex, '[mcp_servers.aegis]\ncommand = "a"\n\n[mcp_servers.aegis]\ncommand = "b"\n');
    assert.throws(
      () => planMcpInstall({ home, projectRoot, ides: ['codex'], command }),
      /mcp_config_duplicate_section/u,
    );
    writeFileSync(codex, 'mcp_servers = { aegis = { command = "a" } }\n');
    assert.throws(
      () => planMcpInstall({ home, projectRoot, ides: ['codex'], command }),
      /mcp_config_unsupported_toml/u,
    );

    // Revalidação: edição entre plano e apply aborta sem sobrescrever.
    writeFileSync(codex, 'model = "antes"\n');
    const stalePlan = planMcpInstall({ home, projectRoot, ides: ['codex'], command });
    writeFileSync(codex, 'model = "editado durante a confirmação"\n');
    assert.throws(() => applyMcpPlan(stalePlan), /mcp_config_changed_since_plan/u);
    assert.equal(readFileSync(codex, 'utf8'), 'model = "editado durante a confirmação"\n');

    // Symlink recusado; alvo intacto. Arquivo novo nasce 0600.
    const sentinel = writeDeep(home, 'sentinel.toml', 'model = "sentinela"\n');
    rmSync(codex);
    symlinkSync(sentinel, codex);
    assert.throws(
      () => planMcpInstall({ home, projectRoot, ides: ['codex'], command }),
      /mcp_config_symlink/u,
    );
    assert.equal(readFileSync(sentinel, 'utf8'), 'model = "sentinela"\n');
    rmSync(codex);
    applyMcpPlan(planMcpInstall({ home, projectRoot, ides: ['codex'], command }));
    assert.equal(statSync(codex).mode & 0o777, 0o600, 'config nova com modo restrito');
    assert.ok(existsSync(codex));
    assert.equal(join(home, '.codex/config.toml'), codex);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});
