// Viewer estático somente-leitura: contrato/estado/evidência de
// `.harness/runtime/` num HTML autocontido (sem JS/rede/relógio: mesmo
// snapshot ⇒ mesmo HTML). Só a casca CLI escreve, e só o HTML (safe_fs).
import { resolve } from 'node:path';
import { isPlainObject } from './canonical_json.mjs';
import { readSafeJson } from './safe_fs.mjs';

/** Artefatos exibidos, em ordem fixa (determinística). */
export const viewerArtifacts = [
  { rel: '.harness/runtime/brief-meta.json', label: 'Brief (metadados)' },
  { rel: '.harness/runtime/contract.json', label: 'Contrato' },
  { rel: '.harness/runtime/contract-verified.json', label: 'Selo humano' },
  { rel: '.harness/runtime/contract-review.json', label: 'Review do contrato (S4.1)' },
  { rel: '.harness/runtime/diff-review.json', label: 'Review do diff (S4.2)' },
  { rel: '.harness/runtime/last-check.json', label: 'Último check' },
];

const maxRenderedJsonChars = 65_536;

/** @param {string} value @returns {string} */
export function escapeHtml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Lê sem mutar; ausente/inválido vira status explícito, nunca exceção.
 * @param {string} repositoryRoot
 * @returns {{ rel: string, label: string, status: string, value: any }[]} */
export function collectViewerSnapshot(repositoryRoot) {
  return viewerArtifacts.map(({ rel, label }) => {
    const res = readSafeJson(resolve(repositoryRoot, rel), { repositoryRoot });
    return { rel, label, status: res.status, value: res.status === 'OK' ? res.value : null };
  });
}

/**
 * @param {any} value
 * @param {string} key
 * @returns {string | null}
 */
function textField(value, key) {
  if (!isPlainObject(value)) return null;
  const field = value[key];
  return typeof field === 'string' && field.trim().length > 0 ? field : null;
}

/**
 * @param {any} value
 * @param {string} key
 * @returns {number | null}
 */
function listLength(value, key) {
  if (!isPlainObject(value)) return null;
  const field = value[key];
  return Array.isArray(field) ? field.length : null;
}

/** @param {{ status: string, value: any } | undefined} contract
 * @returns {{ label: string, text: string }[]} */
function contractRows(contract) {
  if (contract?.status !== 'OK') {
    return [{ label: 'Contrato', text: `ausente (${contract?.status ?? 'MISSING'})` }];
  }
  const scope = isPlainObject(contract.value) && Array.isArray(contract.value['scope'])
    ? contract.value['scope'].filter((item) => typeof item === 'string')
    : [];
  const candidates = [
    ['Escopo', scope.length > 0 ? scope.join(' · ') : null],
    ['Risco', textField(contract.value, 'risk')],
    ['Cenários', listLength(contract.value, 'scenarios')],
    ['Arquivos autorizados', listLength(contract.value, 'authorizedFiles')],
  ];
  return candidates
    .filter(([, text]) => text !== null)
    .map(([label, text]) => ({ label: String(label), text: String(text) }));
}

/** @param {string} label @param {{ status: string } | undefined} entry @param {string} presentText
 * @returns {{ label: string, text: string }} */
function presenceRow(label, entry, presentText) {
  return { label, text: entry?.status === 'OK' ? presentText : `ausente (${entry?.status ?? 'MISSING'})` };
}

/** Resumo defensivo: campo ausente/tipo errado é omitido, nunca inventado.
 * @param {{ rel: string, status: string, value: any }[]} snapshot
 * @returns {{ label: string, text: string }[]} */
export function summarizeViewerSnapshot(snapshot) {
  const byRel = new Map(snapshot.map((entry) => [entry.rel, entry]));
  const get = (name) => byRel.get(`.harness/runtime/${name}`);
  const rows = [];
  const intent = textField(get('brief-meta.json')?.value, 'intent');
  if (intent) rows.push({ label: 'Demanda', text: intent });
  rows.push(...contractRows(get('contract.json')));
  rows.push(presenceRow('Selo humano', get('contract-verified.json'), 'presente'));
  const lastCheck = get('last-check.json');
  rows.push(presenceRow('Último check', lastCheck, 'registrado'));
  const trace = listLength(lastCheck?.value, 'scenarioTrace');
  if (trace !== null) rows.push({ label: 'Cenários rastreados', text: String(trace) });
  return rows;
}

/** @param {any} value @returns {string} */
function renderJsonBlock(value) {
  const text = JSON.stringify(value, null, 2) ?? 'null';
  if (text.length <= maxRenderedJsonChars) return escapeHtml(text);
  return `${escapeHtml(text.slice(0, maxRenderedJsonChars))}\n… [truncado em ${maxRenderedJsonChars} caracteres; fonte completa no artefato]`;
}

/**
 * @param {{ rel: string, label: string, status: string, value: any }[]} snapshot
 * @returns {string} HTML completo, autocontido, sem scripts.
 */
export function renderViewerHtml(snapshot) {
  const summaryRows = summarizeViewerSnapshot(snapshot)
    .map((row) => `      <tr><th>${escapeHtml(row.label)}</th><td>${escapeHtml(row.text)}</td></tr>`)
    .join('\n');
  const sections = snapshot.map((entry) => {
    const body = entry.status === 'OK'
      ? `<pre>${renderJsonBlock(entry.value)}</pre>`
      : `<p class="missing">Não disponível: ${escapeHtml(entry.status)}</p>`;
    return [
      '    <details>',
      `      <summary>${escapeHtml(entry.label)} — <code>${escapeHtml(entry.rel)}</code> (${escapeHtml(entry.status)})</summary>`,
      `      ${body}`,
      '    </details>',
    ].join('\n');
  }).join('\n');
  return [
    '<!DOCTYPE html>',
    '<html lang="pt-BR">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    '<title>Aegis — contrato, estado e evidência</title>',
    '<style>',
    'body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:60rem;padding:0 1rem;line-height:1.5}table{border-collapse:collapse}th,td{border:1px solid #8884;padding:.35rem .7rem;text-align:left;vertical-align:top}details{margin:.8rem 0}summary{cursor:pointer}pre{overflow:auto;background:#8881;padding:1rem}.missing{color:#b00}',
    '</style>',
    '</head>',
    '<body>',
    '  <h1>Aegis — contrato, estado e evidência</h1>',
    '  <p>Projeção somente-leitura de <code>.harness/runtime/</code>. Editar este HTML não altera contrato, selo nem check.</p>',
    '  <table>',
    summaryRows,
    '  </table>',
    sections,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
