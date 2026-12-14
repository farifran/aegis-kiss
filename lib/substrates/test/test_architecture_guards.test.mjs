import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArchitectureRuleLine } from '../../lib/architecture_rules.mjs';
import {
  checkDependencyFreeze,
  checkEmptyCatch,
  checkEncryptedSync,
  checkLayeredImports,
  classifyLayeredPath,
  parseLayeredArchitecture,
  runArchitectureGuards,
} from '../../lib/architecture_guards.mjs';
import { inspectHarnessDiagnostics } from '../../lib/project_onboarding.mjs';

const LAYERED_STATEMENT = 'Respeitar as camadas UI (DOM, listeners/, render/) → Domínio (services/habitActions/, services/selectors.ts, services/analysis.ts, state.ts) → Infra (services/persistence.ts, services/cloud.ts, services/workerClient.ts, services/sync.worker.ts, services/api.ts, services/dataMerge/); UI não acessa persistência/sync diretamente, domínio não importa infraestrutura, UI ou rede.';
const ENCRYPTED_STATEMENT = 'Sincronização sempre criptografada via Web Worker (services/sync.worker.ts + services/workerClient.ts); dados do usuário nunca saem do dispositivo sem criptografia; persistência local em IndexedDB (services/persistence.ts); merge de dados só em services/dataMerge/.';

function rule(line) {
  const parsed = parseArchitectureRuleLine(line);
  assert.ok(parsed, line);
  return parsed;
}

function makeRepo(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aegis-arch-guards-'));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel.split('/').slice(0, -1).join('/')), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

test('parseLayeredArchitecture extrai camadas da regra real do Askesis', () => {
  const layers = parseLayeredArchitecture(LAYERED_STATEMENT);
  assert.ok(layers);
  assert.deepEqual(layers.ui, ['listeners/', 'render/']);
  assert.ok(layers.domain.includes('services/selectors.ts'));
  assert.ok(layers.infra.includes('services/cloud.ts'));
  assert.equal(classifyLayeredPath('listeners/calendar.ts', layers), 'ui');
  assert.equal(classifyLayeredPath('services/analysis.ts', layers), 'domain');
  assert.equal(classifyLayeredPath('services/api.ts', layers), 'infra');
  assert.equal(classifyLayeredPath('services/crypto.ts', layers), null);
  assert.equal(parseLayeredArchitecture('Respeitar fronteiras entre módulos.'), null);
});

test('dependency_guard: manifesto alterado falha; exceção via --allow-outside passa; sem regra não roda', () => {
  const rules = [rule('- `DEPENDENCY-FREEZE` [hard]: Não adicionar, remover ou trocar dependências sem exceção humana explícita.')];
  const changed = checkDependencyFreeze({ rules, changedFiles: ['package.json', 'services/a.ts'], allowedOutsideFiles: [] });
  assert.equal(changed.applicable, true);
  assert.equal(changed.violations.length, 1);
  assert.ok(changed.violations[0].includes('package.json'));
  const allowed = checkDependencyFreeze({ rules, changedFiles: ['package.json'], allowedOutsideFiles: ['package.json'] });
  assert.deepEqual(allowed.violations, []);
  const lock = checkDependencyFreeze({ rules, changedFiles: ['requirements.txt'], allowedOutsideFiles: [] });
  assert.equal(lock.violations.length, 1);
  assert.equal(checkDependencyFreeze({ rules: [], changedFiles: ['package.json'] }).applicable, false);
});

test('layered: UI→Infra e Domínio→Infra falham no diff; UI→Domínio passa; linha não adicionada não conta', () => {
  const rules = [rule(`- \`LAYERED-ARCHITECTURE\` [hard]: ${LAYERED_STATEMENT}`)];
  const dir = makeRepo({
    'listeners/a.ts': "import { x } from '../services/cloud';\nimport { y } from '../services/habitActions';\n",
    'services/analysis.ts': "import { api } from './api';\n",
    'services/api.ts': "import { s } from './selectors';\n",
  });
  try {
    const added = new Map([
      ['listeners/a.ts', new Set([1])],
      ['services/analysis.ts', new Set([1])],
      ['services/api.ts', new Set([1])],
    ]);
    const res = checkLayeredImports({ rules, repositoryRoot: dir, changedFiles: ['listeners/a.ts', 'services/analysis.ts', 'services/api.ts'], addedByFile: added });
    assert.equal(res.applicable, true);
    // Linha 1 de listeners/a.ts (cloud, infra) viola; linha 2 (habitActions, domínio) não.
    // services/analysis.ts → api (infra) viola; services/api.ts → selectors (domínio) é Infra → ok.
    assert.equal(res.violations.length, 2, JSON.stringify(res.violations));
    assert.ok(res.violations[0].includes('listeners/a.ts:L1'));
    assert.ok(res.violations[1].includes('services/analysis.ts:L1'));
    const notAdded = checkLayeredImports({
      rules, repositoryRoot: dir, changedFiles: ['listeners/a.ts'],
      addedByFile: new Map([['listeners/a.ts', new Set([2])]]),
    });
    assert.deepEqual(notAdded.violations, []);
    assert.equal(checkLayeredImports({ rules: [], repositoryRoot: dir, changedFiles: ['listeners/a.ts'] }).applicable, false);
  } finally {
    cleanup(dir);
  }
});

test('encrypted-sync: fetch fora da Infra falha; fetch na Infra passa; crypto fora do worker falha; digest não é flagrado', () => {
  const rules = [
    rule(`- \`LAYERED-ARCHITECTURE\` [hard]: ${LAYERED_STATEMENT}`),
    rule(`- \`ENCRYPTED-SYNC\` [hard]: ${ENCRYPTED_STATEMENT}`),
  ];
  const dir = makeRepo({
    'render/ui.ts': 'const r = await fetch("/api/x");\n',
    'services/api.ts': 'const r = await fetch(input);\n',
    'services/foo.ts': 'const k = await crypto.subtle.encrypt({ name: "AES-GCM" }, key, data);\n',
    'services/bar.ts': 'const h = await crypto.subtle.digest("SHA-256", data);\n',
  });
  try {
    const added = new Map([
      ['render/ui.ts', new Set([1])],
      ['services/api.ts', new Set([1])],
      ['services/foo.ts', new Set([1])],
      ['services/bar.ts', new Set([1])],
    ]);
    const res = checkEncryptedSync({ rules, repositoryRoot: dir, changedFiles: ['render/ui.ts', 'services/api.ts', 'services/foo.ts', 'services/bar.ts'], addedByFile: added });
    assert.equal(res.applicable, true);
    assert.equal(res.violations.length, 2, JSON.stringify(res.violations));
    assert.ok(res.violations.some((v) => v.includes('render/ui.ts')));
    assert.ok(res.violations.some((v) => v.includes('services/foo.ts')));
    assert.ok(res.note.includes('parcial'));
    assert.equal(checkEncryptedSync({ rules: [], repositoryRoot: dir, changedFiles: ['render/ui.ts'] }).applicable, false);
  } finally {
    cleanup(dir);
  }
});

test('empty-catch: catch {} e .catch vazio falham no diff; catch com corpo passa; linha legada não conta', () => {
  const rules = [rule('- `NO-EMPTY-CATCH` [hard]: Nenhum catch {} ou catch(() => {}) vazio novo; todo erro deve ser registrado ou propagado.')];
  const dir = makeRepo({
    'services/a.ts': 'try { f(); } catch {}\ntry { g(); } catch (e) { log(e); }\n',
    'services/b.ts': 'doIt().catch(() => {});\ndoIt().catch(handleError);\n',
    'services/c.ts': 'try {\n  h();\n} catch {\n}\n',
  });
  try {
    const added = new Map([
      ['services/a.ts', new Set([1, 2])],
      ['services/b.ts', new Set([1, 2])],
      ['services/c.ts', new Set([1, 2, 3, 4])],
    ]);
    const res = checkEmptyCatch({ rules, repositoryRoot: dir, changedFiles: ['services/a.ts', 'services/b.ts', 'services/c.ts'], addedByFile: added });
    assert.equal(res.applicable, true);
    assert.equal(res.violations.length, 3, JSON.stringify(res.violations));
    assert.ok(res.violations.some((v) => v.includes('services/a.ts:L1')));
    assert.ok(res.violations.some((v) => v.includes('services/b.ts:L1')));
    assert.ok(res.violations.some((v) => v.includes('services/c.ts:L3')));
    const legacy = checkEmptyCatch({
      rules, repositoryRoot: dir, changedFiles: ['services/a.ts'],
      addedByFile: new Map([['services/a.ts', new Set([2])]]),
    });
    assert.deepEqual(legacy.violations, []);
  } finally {
    cleanup(dir);
  }
});

test('runArchitectureGuards orquestra só as regras presentes', () => {
  const rules = [rule('- `NO-EMPTY-CATCH` [hard]: Nenhum catch {} vazio novo.')];
  const res = runArchitectureGuards({ repositoryRoot: '/nonexistent', rules, changedFiles: [], addedByFile: new Map() });
  assert.equal(res.dependency.applicable, false);
  assert.equal(res.layered.applicable, false);
  assert.equal(res.encryptedSync.applicable, false);
  assert.equal(res.emptyCatch.applicable, true);
});

test('status reflete a nova cobertura: freeze/layered/empty-catch covered, encrypted-sync partial', () => {
  const dir = makeRepo({
    'package.json': JSON.stringify({ name: 'fixture', version: '0.1.0' }),
    'ARCHITECTURE.md': [
      '- `DEPENDENCY-FREEZE` [hard]: Não adicionar, remover ou trocar dependências sem exceção humana explícita.',
      `- \`LAYERED-ARCHITECTURE\` [hard]: ${LAYERED_STATEMENT}`,
      `- \`ENCRYPTED-SYNC\` [hard]: ${ENCRYPTED_STATEMENT}`,
      '- `NO-EMPTY-CATCH` [hard]: Nenhum catch {} ou catch(() => {}) vazio novo.',
      '- `CUSTOM-UNCOVERED` [hard]: Regra sem mecanismo.',
      '',
    ].join('\n'),
  });
  try {
    const diag = inspectHarnessDiagnostics(dir);
    const byId = new Map(diag.hardRules.map((r) => [r.id, r]));
    assert.equal(byId.get('DEPENDENCY-FREEZE')?.status, 'covered');
    assert.ok(byId.get('DEPENDENCY-FREEZE')?.mechanisms.includes('check:dependency_guard'));
    assert.equal(byId.get('LAYERED-ARCHITECTURE')?.status, 'covered');
    assert.ok(byId.get('LAYERED-ARCHITECTURE')?.mechanisms.includes('check:architecture_guards'));
    assert.equal(byId.get('ENCRYPTED-SYNC')?.status, 'partial');
    assert.equal(byId.get('NO-EMPTY-CATCH')?.status, 'covered');
    assert.equal(byId.get('CUSTOM-UNCOVERED')?.status, 'uncovered');
  } finally {
    cleanup(dir);
  }
});
