// Três camadas de commit (aprovado pelo dono, 2026-12-31):
// 1) ferramenta fora do commit (node_modules/ é instalação, não projeto);
// 2) planta revisada pelo dono (ARCHITECTURE.md/AGENTS.md gerados) vai ao
//    repositório, mas nasce RASCUNHO: regra de rascunho não é lei (não é
//    cobrada) e commit da planta só é sugerido após aprovação do dono;
// 3) intimidade da máquina fora sempre (host detectado, chave, caminho
//    local, estado temporário): .gitignore/config local, nunca commitado.
//    Ao clonar em outra casa, o init detecta e reconfigura aquela casa.

export const ARCHITECTURE_DRAFT_MARKER = '<!-- aegis:architecture-status=draft -->';
export const ARCHITECTURE_APPROVED_MARKER = '<!-- aegis:architecture-status=approved -->';
export const AGENTS_DRAFT_MARKER = '<!-- aegis:blueprint-status=draft -->';
export const AGENTS_APPROVED_MARKER = '<!-- aegis:blueprint-status=approved -->';

export const LOCAL_HOST_REL = '.harness/local.json';

// Linhas que o init garante no .gitignore do projeto (camada 3).
export const MACHINE_LOCAL_GITIGNORE_LINES = Object.freeze([
  '.harness/runtime/',
  '.harness/local.json',
  '.harness/local.env',
  '.harness/config/local.json',
]);

const MACHINE_LOCAL_RE = /^(?:\.harness\/(?:runtime(?:\/.*)?|local\.json|local\.env|config\/local\.json)|\.git(?:\/.*)?)$/u;
const TOOL_RE = /^(?:.*\/)?node_modules(?:\/.*)?$/u;
const BLUEPRINT_FILES = new Set(['ARCHITECTURE.md', 'AGENTS.md']);
// Adaptador do host desta casa: regenerado pelo init em cada casa e pode
// ter mesclado config pessoal do dono — fora da sugestão de commit.
const HOST_ADAPTER_FILES = new Set([
  '.opencode/plugins/aegis-brief.js', '.agents/hooks.json', '.agents/aegis_hook.mjs',
  '.claude/settings.json', '.cursor/hooks.json',
]);

/** Classifica um caminho relativo numa das camadas de commit. */
export function classifyCommitLayer(relPath) {
  const rel = String(relPath ?? '').replaceAll('\\', '/').replace(/^\.\//u, '').replace(/:novo$/u, '');
  if (TOOL_RE.test(rel)) return 'tool';
  if (MACHINE_LOCAL_RE.test(rel) || /\.bak-aegis-\d+$/u.test(rel)) return 'machine-local';
  if (BLUEPRINT_FILES.has(rel)) return 'blueprint';
  if (HOST_ADAPTER_FILES.has(rel)) return 'host-adapter';
  return 'project';
}

export function isArchitectureDraft(text) {
  return typeof text === 'string' && text.includes(ARCHITECTURE_DRAFT_MARKER);
}

export function isAgentsBlueprintDraft(text) {
  return typeof text === 'string' && text.includes(AGENTS_DRAFT_MARKER);
}

/** Aprovação do dono: troca o marcador de rascunho pelo de aprovado. */
export function approveBlueprintText(text) {
  return String(text ?? '')
    .replaceAll(ARCHITECTURE_DRAFT_MARKER, ARCHITECTURE_APPROVED_MARKER)
    .replaceAll(AGENTS_DRAFT_MARKER, AGENTS_APPROVED_MARKER)
    .replace(/^> \*\*RASCUNHO[^\n]*\n(?:>[^\n]*\n)*/mu, '');
}

/**
 * Conselho de commit por camada. Planta em rascunho nunca entra em
 * commitNow; ferramenta e intimidade da máquina nunca são commitadas.
 * `draftFiles` refina por arquivo (aprovação parcial libera o aprovado).
 * @param {{ created?: string[], skipped?: string[], blueprintDraft?: boolean, draftFiles?: string[] | null }} [input]
 */
export function commitLayerAdvice({ created = [], skipped = [], blueprintDraft = true, draftFiles = null } = {}) {
  const touched = [...new Set([...created, ...skipped])];
  const isDraft = (rel) => (draftFiles ? draftFiles.includes(rel) : blueprintDraft);
  const commitNow = touched.filter((rel) => {
    const layer = classifyCommitLayer(rel);
    return layer === 'project' || (layer === 'blueprint' && !isDraft(rel));
  });
  const waitApproval = touched.filter(
    (rel) => classifyCommitLayer(rel) === 'blueprint' && isDraft(rel),
  );
  return {
    commitNow,
    waitApproval,
    hostLocal: touched.filter((rel) => classifyCommitLayer(rel) === 'host-adapter'),
    neverCommit: ['node_modules', ...MACHINE_LOCAL_GITIGNORE_LINES],
    blueprintDraft: waitApproval.length > 0,
  };
}

/** Linhas explícitas das três camadas p/ instalador e doctor. */
export function commitLayerLines(advice) {
  const lines = [
    `Camada 1 (ferramenta, fora do commit): node_modules/ é a instalação do Aegis/dependências — nunca commite; quem clonar reinstala.`,
    advice.waitApproval.length > 0
      ? `Camada 2 (planta, aguardando o dono): ${advice.waitApproval.join(', ')} nasceu RASCUNHO — revise, aprove trocando o marcador draft por approved e só então commite; rascunho não vira lei nem é cobrado antes da aprovação.`
      : 'Camada 2 (planta): ARCHITECTURE.md/AGENTS.md aprovados pelo dono vão ao repositório e podem ser commitados.',
    `Camada 3 (intimidade desta máquina, nunca commitar): ${MACHINE_LOCAL_GITIGNORE_LINES.join(', ')} — host detectado, chave (só o nome da env é gravado), caminho local e estado temporário ficam fora; ao clonar em outra casa, rode o init de novo e aquela casa se reconfigura.`,
  ];
  if (advice.hostLocal?.length > 0) {
    lines.push(`Adaptador do host desta casa (${advice.hostLocal.join(', ')}): fora da sugestão de commit — cada casa regenera o seu no init; commite só se o dono quiser compartilhar conscientemente.`);
  }
  if (advice.commitNow.length > 0) {
    lines.push(`Pode commitar agora (config do projeto${advice.blueprintDraft ? ', sem a planta em rascunho' : ''}): ${advice.commitNow.join(', ')} (+ package.json/lockfile se mudaram).`);
  }
  return lines;
}

/**
 * Pergunta guiada quando o host é ambíguo: opções fechadas com o comando
 * exato de cada escolha. Nunca chuta config global.
 * @param {string[]} candidates
 * @param {string} command
 */
export const HOST_SELECTION_OPTIONS = Object.freeze(['muse', 'opencode', 'antigravity', 'codex', 'claude', 'cursor']);
export function hostAmbiguityQuestion(candidates, command = 'aegis') {
  const detected = [...new Set(candidates)].filter(Boolean);
  const options = [...new Set([...detected, ...HOST_SELECTION_OPTIONS])];
  return {
    question: `Qual ambiente agêntico você usa neste projeto? (${options.join(' / ')} / outro:<nome> / none; múltiplas casas separadas por vírgula) Nada foi escrito nas configs globais enquanto isso não for respondido.`,
    options: [...options.map((ide) => ({ ide, command: `${command} init --ide ${ide} --yes` })),
      { ide: 'other', command: `${command} init --ide other:<nome> --yes` },
      { ide: 'none', command: `${command} init --ide none --yes` }],
  };
}
/** Seleção interativa: número, nome, outro:<nome>, none ou lista por vírgula. */
export function parseHostSelection(input, options = HOST_SELECTION_OPTIONS) {
  const raw = String(input ?? '').trim().toLowerCase();
  if (!raw) return null;
  const all = [...options, 'other', 'none'];
  return raw.split(',').map((part) => {
    const token = part.trim();
    if (/^\d+$/u.test(token)) return all[Number(token) - 1] ?? null;
    if (token.startsWith('outro:')) return `other:${token.slice(6)}`;
    return token;
  }).filter(Boolean).join(',') || null;
}
