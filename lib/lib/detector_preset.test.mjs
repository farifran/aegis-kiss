import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { parseInitArgs } from './cli_args.mjs';
import { detectorSummaryLines } from './cli_init.mjs';
import {
  buildDetectorPreset, callDetectorPreset, detectorApiKeySetupHint, detectorWarnings, isTrainingModel, isValidEnvName,
} from './detector_preset.mjs';
import { runHarnessDoctor } from './doctor.mjs';
import { checksumLine, formatVersion, tarballName } from './package_identity.mjs';
import { loadProjectConfig } from './workspace_observer.mjs';

test('preset: só nome da env, modelo distinto, treino conhecido marcado', () => {
  const preset = buildDetectorPreset({ model: 'deepseek-v4.1-flash', robotModel: 'glm-5.3' });
  assert.equal(preset.preset, 'openai-compatible');
  assert.equal(preset.apiKeyEnv, 'OPENAI_API_KEY');
  assert.equal(JSON.stringify(preset).includes('sk-'), false);
  assert.deepEqual(preset.envAllowlist, ['OPENAI_API_KEY']);
  assert.throws(() => buildDetectorPreset({ model: 'glm-5.3', robotModel: 'x/glm-5.3' }), /equals_robot/);
  assert.throws(() => buildDetectorPreset({ model: 'a', robotModel: 'b', apiKeyEnv: 'sk-segredo' }), /api_key_env/);
  assert.throws(() => buildDetectorPreset({ model: 'a', robotModel: 'b', baseUrl: 'http://exemplo.com/v1' }), /https_required/);
  const training = buildDetectorPreset({ model: 'beam-contributor', robotModel: 'glm-5.3' });
  assert.equal(training.trainsOnRequests, true);
  assert.match(detectorWarnings(training)[0], /treina com requisições/);
  assert.equal(isTrainingModel('deepseek-v4.1-flash'), false);
});

test('chave ausente: init/doctor dão próximo passo exato no CLI, sem pedir no chat nem gravar valor', () => {
  const hunter = buildDetectorPreset({ model: 'det', robotModel: 'rob', apiKeyEnv: 'OPENCODE_API_KEY' });
  const missing = detectorSummaryLines(hunter, {}).join('\n');
  assert.match(missing, /Ação necessária: env OPENCODE_API_KEY não definida/);
  assert.match(missing, /export OPENCODE_API_KEY="<sua chave>"/);
  assert.match(missing, /\$env:OPENCODE_API_KEY="<sua chave>"/);
  assert.match(missing, /nunca no chat/);
  assert.match(missing, /doctor/);
  const present = detectorSummaryLines(hunter, { OPENCODE_API_KEY: 'valor-que-nao-pode-vazar' }).join('\n');
  assert.match(present, /definida neste ambiente \(valor não gravado\)/);
  assert.equal(present.includes('valor-que-nao-pode-vazar'), false);
  assert.match(detectorApiKeySetupHint('OPENCODE_API_KEY', 'npx aegis'), /rode npx aegis doctor/);
  assert.equal(JSON.stringify(hunter).includes('valor-que-nao-pode-vazar'), false);
});

test('envAllowlist: minúscula passa, preload não', () => {
  assert.equal(isValidEnvName('http_proxy'), true);
  assert.equal(isValidEnvName('LD_PRELOAD'), false);
  assert.equal(isValidEnvName('NODE_OPTIONS'), false);
});

test('preset chama OpenAI-compatível sem vazar chave no erro', async () => {
  const config = buildDetectorPreset({ model: 'det', robotModel: 'rob', baseUrl: 'https://api.exemplo.test/v1' });
  /** @type {any} */
  let seen;
  const content = await callDetectorPreset(config, [{ role: 'user', content: 'oi' }], {
    env: { OPENAI_API_KEY: 'segredo-teste' },
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: '{"questions":[]}' } }] }) };
    },
  });
  assert.equal(content, '{"questions":[]}');
  assert.equal(seen?.url, 'https://api.exemplo.test/v1/chat/completions');
  assert.equal(seen?.init.headers.authorization, 'Bearer segredo-teste');
  assert.equal(seen?.init.headers['x-opencode-session'], undefined);
  const goConfig = buildDetectorPreset({
    model: 'det', robotModel: 'rob', baseUrl: 'https://opencode.ai/inference/go/openai/v1', apiKeyEnv: 'OPENCODE_API_KEY',
  });
  await callDetectorPreset(goConfig, [{ role: 'user', content: 'oi' }], {
    env: { OPENCODE_API_KEY: 'segredo-teste' },
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: '{"questions":[]}' } }] }) };
    },
  });
  assert.match(seen?.init.headers['x-opencode-session'] ?? '', /^ses_aegis_[0-9a-f]{32}$/u);
  await assert.rejects(
    callDetectorPreset(config, [], { env: {}, fetchImpl: async () => { throw new Error('não chama'); } }),
    /detector_api_key_missing:OPENAI_API_KEY/,
  );
  await assert.rejects(
    callDetectorPreset(config, [], {
      env: { OPENAI_API_KEY: 'segredo-teste' },
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{}' }),
    }),
    (err) => !String(err instanceof Error ? err.message : err).includes('segredo-teste'),
  );
});

test('config preset + envAllowlist minúscula carregam; preset+command recusado', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-detector-'));
  try {
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    const write = (hunter) => writeFileSync(
      resolve(repo, '.harness/config/project.json'),
      JSON.stringify({ sourceRoots: ['src'], ambiguityHunter: hunter }),
    );
    write({ ...buildDetectorPreset({ model: 'det', robotModel: 'rob' }), envAllowlist: ['http_proxy', 'http_proxy'] });
    const loaded = loadProjectConfig(repo).ambiguityHunter;
    assert.equal(loaded?.preset, 'openai-compatible');
    assert.deepEqual(loaded?.envAllowlist, ['http_proxy']);
    write({ enabled: true, preset: 'openai-compatible', command: ['node', 'x.mjs'], model: 'det', robotModel: 'rob', baseUrl: 'https://a.test/v1', apiKeyEnv: 'K' });
    assert.match(loadProjectConfig(repo).ambiguityHunter?.error ?? '', /preset_and_command/);
    write({ enabled: true, command: ['node', 'x.mjs'], model: 'det', robotModel: 'rob', envAllowlist: ['LD_PRELOAD'] });
    assert.match(loadProjectConfig(repo).ambiguityHunter?.error ?? '', /envAllowlist/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('init args: detector exige robot, no-detector conflita, teto validado', () => {
  const parsed = parseInitArgs(['--yes', '--detector', 'det', '--robot', 'rob', '--max-questions=3']);
  assert.equal(parsed.detector.model, 'det');
  assert.equal(parsed.detector.maxQuestions, 3);
  assert.throws(() => parseInitArgs(['--detector', 'det']), /missing_required_flag:--robot/);
  assert.throws(() => parseInitArgs(['--no-detector', '--detector', 'det', '--robot', 'rob']), /incompatible_flags/);
  assert.throws(() => parseInitArgs(['--detector', 'det', '--robot', 'rob', '--max-questions', '9']), /max-questions/);
});

test('doctor: detector desligado/treino/chave ausente e selo sem TTY avisam', () => {
  const repo = mkdtempSync(resolve(tmpdir(), 'aegis-doctor-detector-'));
  try {
    mkdirSync(resolve(repo, 'src'), { recursive: true });
    mkdirSync(resolve(repo, '.harness/config'), { recursive: true });
    const write = (hunter) => writeFileSync(
      resolve(repo, '.harness/config/project.json'),
      JSON.stringify({ sourceRoots: ['src'], ...(hunter ? { ambiguityHunter: hunter } : {}) }),
    );
    write(null);
    let codes = runHarnessDoctor(repo, { env: {}, isTty: false }).checks.map((c) => c.code);
    assert.ok(codes.includes('DOCTOR_DETECTOR_OFF'));
    assert.ok(codes.includes('DOCTOR_SEAL_TTY'));
    write(buildDetectorPreset({ model: 'beam-contributor', robotModel: 'glm-5.3' }));
    codes = runHarnessDoctor(repo, { env: { OPENAI_API_KEY: 'x' }, isTty: true }).checks.map((c) => c.code);
    assert.ok(codes.includes('DOCTOR_DETECTOR_WARN'));
    assert.ok(codes.includes('DOCTOR_SEAL_TTY_OK'));
    write(buildDetectorPreset({ model: 'det', robotModel: 'rob' }));
    const missingCheck = runHarnessDoctor(repo, { env: {}, isTty: true }).checks.find((c) => c.code === 'DOCTOR_DETECTOR_KEY_MISSING');
    assert.ok(missingCheck);
    assert.match(missingCheck?.fixHint ?? '', /export OPENAI_API_KEY="<sua chave>"/);
    assert.match(missingCheck?.fixHint ?? '', /nunca no chat/);
    assert.match(missingCheck?.fixHint ?? '', /doctor/);
    codes = runHarnessDoctor(repo, { env: { OPENAI_API_KEY: 'x' }, isTty: true }).checks.map((c) => c.code);
    assert.ok(codes.includes('DOCTOR_DETECTOR_OK'));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('identidade: version com commit, tarball nomeado, checksum', () => {
  assert.equal(formatVersion({ version: '0.1.0', commit: 'abcdef123456' }), '@farifran/aegis 0.1.0 (commit abcdef1)');
  assert.match(formatVersion({ version: '0.1.0' }), /commit desconhecido/);
  assert.equal(tarballName({ version: '0.1.0', commit: 'abcdef123456' }), 'farifran-aegis-0.1.0-abcdef1.tgz');
  assert.equal(tarballName({ version: '0.1.0', commit: 'abcdef123456', dirty: true }), 'farifran-aegis-0.1.0-abcdef1-dirty.tgz');
  assert.equal(checksumLine('AB12', 'x.tgz'), 'ab12  x.tgz\n');
});
