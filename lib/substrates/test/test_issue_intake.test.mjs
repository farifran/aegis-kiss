import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, resolve } from 'node:path';
import process from 'node:process';
import { formatIssueDemand, resolveIssueDemand, stripInvisibleUnicode, stripNoisyIssueSections } from '../../lib/issue_intake.mjs';
import { captureDemand, discoverWorkspace, maxDemandBytes } from '../../lib/workspace_observer.mjs';

const rootDir = resolve(import.meta.dirname, '../../..');

// 1. Strip noisy comments, debug <details>, and log fences while keeping normal code/prose.
const rawBody = [
  '<!-- template hint -->',
  'Implementar validação de limite diário.',
  '',
  '<details><summary>Debug Logs</summary>',
  'Error: noisy stacktrace',
  '</details>',
  '',
  '```log',
  '[2026-11-12] noisy ci output',
  '```',
  '',
  '```ts',
  'export const limit = 100;',
  '```',
].join('\n');

const cleanedBody = stripNoisyIssueSections(rawBody);
assert.equal(cleanedBody.includes('template hint'), false);
assert.equal(cleanedBody.includes('noisy stacktrace'), false);
assert.equal(cleanedBody.includes('noisy ci output'), false);
assert.equal(cleanedBody.includes('Implementar validação de limite diário.'), true);
assert.equal(cleanedBody.includes('export const limit = 100;'), true);

// 2. Block magic capture when multiple open issues exist.
await assert.rejects(
  () => resolveIssueDemand([], {
    repositoryRoot: rootDir,
    execGh: async () => [
      { number: 1, title: 'Primeira issue' },
      { number: 2, title: 'Segunda issue' },
    ],
  }),
  /multiple_open_issues/,
);

// 3. Reject when no open issues exist.
await assert.rejects(
  () => resolveIssueDemand([], {
    repositoryRoot: rootDir,
    execGh: async () => [],
  }),
  /no_open_issues/,
);

// 4. Allow automatic capture only when a single open issue exists (without comments).
let requestedFields = '';
const singleResolved = await resolveIssueDemand([], {
  repositoryRoot: rootDir,
  execGh: async (ghArgs) => {
    if (ghArgs[1] === 'list') return [{ number: 7, title: 'Única issue aberta' }];
    requestedFields = ghArgs[ghArgs.indexOf('--json') + 1];
    return { number: 7, title: 'Única issue aberta', body: 'Corpo objetivo da demanda.' };
  },
});
assert.equal(requestedFields, 'number,title,body');
assert.equal(singleResolved.issueRef, '#7');
assert.equal(singleResolved.demandText, '# Issue #7: Única issue aberta\n\nCorpo objetivo da demanda.');

// 5. Normal demand keeps 64 KB ceiling, while issue demand scales up to accommodate issue size.
const oversizeNormal = 'a'.repeat(maxDemandBytes + 100);
assert.throws(() => captureDemand([oversizeNormal]), /input_too_large/);

const largeIssue = formatIssueDemand({
  number: 99,
  title: 'Issue estruturada extensa',
  body: 'x'.repeat(maxDemandBytes + 1024),
});
assert.ok(largeIssue.maxBytes > maxDemandBytes);
const capturedLargeIssue = captureDemand([largeIssue.demandText], { maxBytes: largeIssue.maxBytes });

const tempDir = mkdtempSync(resolve(tmpdir(), 'aegis-issue-intake-'));
try {
  mkdirSync(resolve(tempDir, 'src'), { recursive: true });
  writeFileSync(resolve(tempDir, 'src/index.ts'), 'export function ok(): number { return 1; }\n');
  const discovery = discoverWorkspace(tempDir);
  assert.equal(discovery.status, 'SOURCE_OBSERVED');
  assert.ok(capturedLargeIssue.includes('# Issue #99'));

  // 6. End-to-end CLI test with local issue file via `./aegis --issue`.
  cpSync(resolve(rootDir, 'aegis'), resolve(tempDir, 'aegis'));
  cpSync(resolve(rootDir, 'lib'), resolve(tempDir, 'lib'), { recursive: true });
  symlinkSync(resolve(rootDir, 'node_modules'), resolve(tempDir, 'node_modules'));
  mkdirSync(resolve(tempDir, '.harness/runtime'), { recursive: true });
  writeFileSync(resolve(tempDir, 'issue-sample.md'), [
    '# Suporte a limite de estorno',
    '',
    '<!-- ignored comment -->',
    'Rejeitar estorno acima do saldo diário.',
    '',
    '```log',
    'noisy log line',
    '```',
  ].join('\n'));

  const stdout = execFileSync('bash', ['./aegis', '--issue', 'issue-sample.md'], {
    cwd: tempDir,
    encoding: 'utf8',
    env: { ...process.env, AEGIS_ROOT: tempDir },
  });
  assert.ok(stdout.includes('[AEGIS][BRIEF] OK'));
  const briefMd = readFileSync(resolve(tempDir, '.harness/runtime/brief.md'), 'utf8');
  assert.ok(briefMd.includes('# Issue: Suporte a limite de estorno'));
  assert.ok(briefMd.includes('Rejeitar estorno acima do saldo diário.'));
  assert.equal(briefMd.includes('noisy log line'), false);
  assert.equal(briefMd.includes('ignored comment'), false);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

// 7. AC-1: defaultExecGh sanitiza o env do gh (sem segredo/tokens, HOME preservado, PATH sem relativos).
const ghEnvTemp = mkdtempSync(resolve(tmpdir(), 'aegis-gh-env-'));
const savedChildEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GH_TOKEN: process.env.GH_TOKEN,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  AEGIS_TEST_SECRET: process.env.AEGIS_TEST_SECRET,
};
try {
  const fakeBin = resolve(ghEnvTemp, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  const fakeHome = resolve(ghEnvTemp, 'home');
  mkdirSync(fakeHome, { recursive: true });
  const fakeGhPath = resolve(fakeBin, 'gh');
  writeFileSync(fakeGhPath, [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "fs.writeFileSync('gh-env-dump.json', JSON.stringify({ keys: Object.keys(process.env), HOME: process.env.HOME ?? null, PATH: process.env.PATH ?? '' }));",
    "process.stdout.write(JSON.stringify({ number: 7, title: 'Issue fake', body: 'corpo da issue fake' }));",
    '',
  ].join('\n'));
  chmodSync(fakeGhPath, 0o755);
  process.env.HOME = fakeHome;
  process.env.GH_TOKEN = 'gh-token-test';
  process.env.GITHUB_TOKEN = 'github-token-test';
  process.env.AEGIS_TEST_SECRET = 'segredo-test';
  process.env.PATH = ['./evil-bin', fakeBin, savedChildEnv.PATH ?? ''].join(delimiter);
  const resolvedFake = await resolveIssueDemand(['7'], { repositoryRoot: ghEnvTemp });
  assert.equal(resolvedFake.issueRef, '#7');
  assert.equal(resolvedFake.demandText.includes('Issue fake'), true);
  const ghDump = JSON.parse(readFileSync(resolve(ghEnvTemp, 'gh-env-dump.json'), 'utf8'));
  assert.equal(ghDump.keys.includes('AEGIS_TEST_SECRET'), false);
  assert.equal(ghDump.keys.includes('GH_TOKEN'), false);
  assert.equal(ghDump.keys.includes('GITHUB_TOKEN'), false);
  assert.equal(ghDump.HOME, fakeHome);
  assert.equal(ghDump.PATH.includes('evil-bin'), false);
  const ghPathEntries = ghDump.PATH.split(delimiter).filter((entry) => entry.length > 0);
  assert.equal(ghPathEntries.every((entry) => isAbsolute(entry)), true);
} finally {
  for (const [key, value] of Object.entries(savedChildEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(ghEnvTemp, { recursive: true, force: true });
}

// 8. AC-3: stripInvisibleUnicode e formatIssueDemand removem Unicode invisível/bidi preservando PT-BR e vazio.
assert.equal(stripInvisibleUnicode(''), '');
assert.equal(stripInvisibleUnicode('Ação rápida: validação de café & pão'), 'Ação rápida: validação de café & pão');
const dirtyUnicode = '\uFEFFValidar\u200B limite\u202E secreto\u2066 com\u00AD hifenização\u200F';
assert.equal(stripInvisibleUnicode(dirtyUnicode), 'Validar limite secreto com hifenização');
const sanitizedIssue = formatIssueDemand({
  number: 42,
  title: 'Corrigir\u200B autenticação\u202E OAuth',
  body: '\uFEFFImplementar\u2066 validação\u00AD de sessão.',
});
assert.equal(sanitizedIssue.demandText, '# Issue #42: Corrigir autenticação OAuth\n\nImplementar validação de sessão.');
assert.equal(/[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/u.test(sanitizedIssue.demandText), false);

// 9. D8: título colapsa whitespace, número exige inteiro positivo, preview
// sanitizado e contagem no teto da lista é "at least".
assert.equal(
  formatIssueDemand({ number: 5, title: '  Corrigir\n\t login   OAuth  ', body: 'Corpo.' }).demandText,
  '# Issue #5: Corrigir login OAuth\n\nCorpo.',
);
for (const badNumber of [0, -1, 1.5, Number.NaN, '7']) {
  assert.throws(() => formatIssueDemand({ number: badNumber, title: 'Título', body: '' }), /invalid_issue_number/);
}
await assert.rejects(() => resolveIssueDemand(['#0'], { repositoryRoot: rootDir, execGh: async () => ({}) }), /invalid_issue_reference/);
await assert.rejects(
  () => resolveIssueDemand([], {
    repositoryRoot: rootDir,
    execGh: async () => [
      { number: 1, title: 'Primeira\n# Issue #99: injetada' },
      { number: 'x', title: 'Segunda\u200B issue' },
    ],
  }),
  (error) => {
    assert.match(error.message, /multiple_open_issues:2 open issues/);
    assert.equal(error.message.includes('\n'), false);
    assert.equal(error.message.includes('\u200B'), false);
    assert.ok(error.message.includes('#1 Primeira # Issue #99: injetada'));
    assert.ok(error.message.includes('#? Segunda issue'));
    return true;
  },
);
await assert.rejects(
  () => resolveIssueDemand([], {
    repositoryRoot: rootDir,
    execGh: async () => Array.from({ length: 20 }, (_, i) => ({ number: i + 1, title: `Issue ${i + 1}` })),
  }),
  /multiple_open_issues:at least 20 open issues/,
);

process.stdout.write('[AEGIS][TEST] issue intake adapter and dynamic byte budget: PASS\n');
