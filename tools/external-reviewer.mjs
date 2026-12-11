#!/usr/bin/env node
// Reviewer externo OPCIONAL, fora do core do Aegis: para contrato de risco alto
// quando não há subagente de IDE. Fala com endpoint OpenAI-compatível
// (incl. Ollama local em http://localhost:11434/v1). Nunca é dependência do
// core, nunca imprime a chave e só devolve identidade + digest da revisão,
// prontos para: aegis record-review PASS --reviewer <id> --review-digest <sha256>
// Config por ambiente: AEGIS_REVIEWER_BASE_URL, AEGIS_REVIEWER_MODEL,
// AEGIS_REVIEWER_API_KEY (opcional p/ Ollama), AEGIS_REVIEWER_ID.
// Uso: node tools/external-reviewer.mjs [--contract caminho] [--dry-run]
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const MAX_CONTRACT_BYTES = 64 * 1024;

function parseArgs(argv) {
  let contractPath = '.harness/runtime/contract.md';
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--contract' && argv[i + 1]) { contractPath = argv[i + 1]; i += 1; }
    else throw new Error(`unknown_argument:${argv[i]}`);
  }
  return { contractPath, dryRun };
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function main() {
  const { contractPath, dryRun } = parseArgs(process.argv.slice(2));
  const baseUrl = (process.env.AEGIS_REVIEWER_BASE_URL || '').replace(/\/+$/u, '');
  const model = process.env.AEGIS_REVIEWER_MODEL || '';
  const reviewerId = process.env.AEGIS_REVIEWER_ID || 'external-reviewer';
  if (!baseUrl || !model) {
    throw new Error('configure AEGIS_REVIEWER_BASE_URL e AEGIS_REVIEWER_MODEL (ex.: Ollama http://localhost:11434/v1)');
  }
  const contractText = readFileSync(contractPath, 'utf8');
  if (Buffer.byteLength(contractText, 'utf8') > MAX_CONTRACT_BYTES) throw new Error('contract_too_large');
  const prompt = [
    'Você é um reviewer independente e somente-leitura. Audite o contrato abaixo:',
    'cenários AC-* falsificáveis, fronteiras, riscos e lacunas materiais.',
    'Responda com a primeira linha exatamente PASS ou FAIL, seguida de motivos curtos.',
    '--- CONTRATO ---',
    contractText,
  ].join('\n');
  if (dryRun) {
    process.stdout.write(`${JSON.stringify({ dryRun: true, reviewerId, model, contractDigest: sha256(contractText), promptBytes: Buffer.byteLength(prompt, 'utf8') })}\n`);
    return;
  }
  const headers = { 'content-type': 'application/json' };
  if (process.env.AEGIS_REVIEWER_API_KEY) headers.authorization = `Bearer ${process.env.AEGIS_REVIEWER_API_KEY}`;
  const res = await globalThis.fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0 }),
    signal: globalThis.AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`reviewer_http_${res.status}`);
  const payload = await res.json();
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new Error('reviewer_empty_response');
  const verdict = /^PASS\b/u.test(content.trim()) ? 'PASS' : 'FAIL';
  const reviewDigest = sha256(`${model}\n${sha256(contractText)}\n${content}`);
  process.stdout.write(`${JSON.stringify({ reviewerId, model, verdict, reviewDigest })}\n`);
  if (verdict !== 'PASS') process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`[AEGIS][EXTERNAL-REVIEWER] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
