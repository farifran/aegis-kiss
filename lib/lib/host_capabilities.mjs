// Sonda de capacidades do ambiente agêntico (host) na instalação.
//
// A casa (Antigravity/Codex/OpenCode/Claude/Cursor ou uma futura) não é
// conhecida pelo nome: o instalador pergunta à casa o que ela sabe fazer,
// com sondas pequenas e seguras, e traduz para um perfil LOCAL
// (.harness/local.json, ignorado pelo git — intimidade da máquina).
//
// Confiança por capacidade, nunca chute:
// - 'proven': a sonda observou de verdade (marcador/config/env presente);
// - 'documentation': perfil conhecido declara (atalho), sonda não provou;
// - 'unverified': ninguém provou — o fiscal usa o caminho seguro.
// Valor de env/chave nunca entra no perfil: só o NOME da variável.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Atalhos conhecidos (documentação de cada casa). Declarado ≠ provado:
// a sonda rebaixa para 'documentation' o que não observar.
export const KNOWN_HOST_PROFILES = Object.freeze({
  muse: {
    markers: ['.muse'],
    envVars: ['MUSE_AGENT', 'MUSE_SESSION', 'HATCH_API_SOCKET'],
    configByCap: {},
    declared: { askUser: true, subagents: true, mcpConfig: false, hooks: false, ownComputer: true, browser: true, ownerChannel: true },
    note: 'Muse: subagentes isolados, opções ao dono, computador e navegador próprios, canal com o dono (ex.: WhatsApp); selo humano é decisão do dono, nunca forjado pelo agente',
  },
  opencode: {
    markers: ['.opencode', 'opencode.json', 'opencode.jsonc'],
    envVars: ['OPENCODE'],
    configByCap: { mcpConfig: [['opencode.json','"mcp"'],['opencode.jsonc','"mcp"']], hooks: [['.opencode/plugins',null]] },
    declared: { askUser: true, subagents: true, mcpConfig: true, hooks: true },
  },
  antigravity: {
    markers: ['.agents/hooks.json'],
    envVars: ['ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID'],
    configByCap: { hooks: [['.agents/hooks.json','hooks']] },
    declared: { askUser: true, subagents: true, mcpConfig: true, hooks: true },
  },
  claude: {
    markers: ['.claude', 'CLAUDE.md'],
    envVars: ['CLAUDECODE', 'CLAUDE_CODE'],
    configByCap: { mcpConfig: [['.mcp.json','mcpServers']], hooks: [['.claude/settings.json','"hooks"']] },
    declared: { askUser: true, subagents: true, mcpConfig: true, hooks: true },
  },
  cursor: {
    markers: ['.cursor', '.cursorrules'],
    envVars: ['CURSOR_AGENT'],
    configByCap: { mcpConfig: [['.cursor/mcp.json','mcpServers']], hooks: [['.cursor/hooks.json','hooks']] },
    declared: { askUser: false, subagents: false, mcpConfig: true, hooks: true },
  },
  codex: {
    markers: ['.codex'],
    envVars: ['CODEX_THREAD_ID', 'CODEX_SANDBOX'],
    configByCap: { mcpConfig: [['.codex/config.toml','mcp_servers']] },
    declared: { askUser: false, subagents: true, mcpConfig: true, hooks: false },
  },
});

export const HOST_CAPABILITIES = Object.freeze(['askUser', 'subagents', 'mcpConfig', 'hooks', 'ownComputer', 'browser', 'ownerChannel']);

// Caminho seguro quando a capacidade não foi provada.
const SAFE_PATH = Object.freeze({
  askUser: 'pergunta fechada no CLI (init/brief), sem depender da conversa do host',
  subagents: 'Detector pelo preset próprio do Aegis, sem subagente do host',
  mcpConfig: 'não escrever config global; só com host declarado (--ide)',
  hooks: 'sem hook do host; fluxo pelo CLI/observe-act',
  ownComputer: 'sem computador próprio presumido; só arquivos do projeto',
  browser: 'sem navegador presumido; não depender de browser do host',
  ownerChannel: 'pergunta/selo pelo CLI; selo humano nunca forjado',
});

function envPresent(env, name) {
  const value = env?.[name];
  return Boolean(value) && !['0', 'false', 'no'].includes(String(value).trim().toLowerCase());
}

function capabilityValue(confidence, declared) {
  if (confidence === 'proven') return true;
  if (confidence === 'unverified') return null;
  return declared ?? null;
}

function multiHostProfile(repositoryRoot, ide, env) {
  const profiles = ide.hosts.map((host) => probeHostCapabilities({ repositoryRoot, ide: { name: host, candidates: [host], evidence: ide.evidence ?? [] }, env }));
  return { schema: 'aegis.host-profile.v1', host: ide.hosts[0], hosts: ide.hosts, candidates: ide.hosts, ambiguous: false, profiles, capabilities: profiles[0].capabilities, note: 'múltiplas casas declaradas/detectadas: perfil local por casa; intimidade fora do commit; selo humano nunca forjado' };
}

function unconfirmedHostProfile(ide) {
  return {
    schema: 'aegis.host-profile.v1',
    host: null,
    candidates: ide?.candidates ?? [],
    ambiguous: ide?.ambiguous === true,
    capabilities: Object.fromEntries(HOST_CAPABILITIES.map((cap) => [cap, {
      value: null, confidence: 'unverified', evidence: [], safePath: SAFE_PATH[cap],
    }])),
    note: 'host não confirmado: nenhuma capacidade presumida; caminho seguro em tudo até o dono responder qual casa usa',
  };
}

/**
 * Sonda o host detectado e devolve o perfil local com confiança por
 * capacidade. Host ambíguo/desconhecido: perfil null + pergunta (quem
 * chama já tem a pergunta guiada); nunca chuta config global.
 * @param {{ repositoryRoot: string, ide?: object|null, env?: object }} input
 */
export function probeHostCapabilities({ repositoryRoot, ide = null, env = process.env } = /** @type {{ repositoryRoot: string, ide?: object|null, env?: object }} */ ({ repositoryRoot: '' })) {
  const early = earlyHostProfile(repositoryRoot, ide, env);
  if (early) return early;
  return confirmedHostProfile({ repositoryRoot, ide, env, host: ide.name });
}

function earlyHostProfile(repositoryRoot, ide, env) {
  if (Array.isArray(ide?.hosts) && ide.hosts.length > 1) return multiHostProfile(repositoryRoot, ide, env);
  const host = ide?.name ?? null;
  if (!host || host === 'none' || ide?.ambiguous) return unconfirmedHostProfile(ide);
  return null;
}

function confirmedHostProfile({ repositoryRoot, ide, env, host }) {
  const known = KNOWN_HOST_PROFILES[host] ?? null;
  const observation = observeHostSignals({ repositoryRoot, ide, env, known });
  const capabilities = buildHostCapabilities({ repositoryRoot, known, observation });
  return {
    schema: 'aegis.host-profile.v1',
    host,
    hosts: [host],
    ...(known?.note ? { hostNote: known.note } : {}),
    candidates: [host],
    ambiguous: false,
    knownProfile: Boolean(known),
    capabilities,
    note: known
      ? 'perfil conhecido é atalho: só vira provado o que a sonda observou; o resto usa caminho seguro'
      : 'casa desconhecida/manual: sonda sem atalho; capacidade não provada usa caminho seguro',
  };
}

function observeHostSignals({ repositoryRoot, ide, env, known }) {
  const markersPresent = (known?.markers ?? []).filter((m) => existsSync(resolve(repositoryRoot, m)));
  const envPresentNames = (known?.envVars ?? []).filter((v) => envPresent(env, v));
  const explicit = (ide?.evidence ?? []).some((e) => String(e).startsWith('--ide '));
  return {
    markersPresent, envPresentNames, explicit,
    hostObserved: markersPresent.length > 0 || envPresentNames.length > 0 || explicit,
  };
}

function provenCapabilityEvidence(repositoryRoot, known, cap) {
  const genericByCap = {
    mcpConfig: [['.mcp.json', 'mcpServers'], ['.cursor/mcp.json', 'mcpServers']],
    hooks: [['.agents/hooks.json', 'hooks'], ['.cursor/hooks.json', 'hooks']],
  };
  const configByCap = known?.configByCap ?? genericByCap;
  if (cap !== 'mcpConfig' && cap !== 'hooks') return [];
  return (configByCap[cap] ?? []).filter(([file, needle]) => {
    const abs = resolve(repositoryRoot, file);
    if (!existsSync(abs)) return false;
    if (!needle) return true;
    try { return readFileSync(abs, 'utf8').includes(needle); } catch { return false; }
  }).map(([file]) => `config no projeto: ${file}`);
}

function buildHostCapabilities({ repositoryRoot, known, observation }) {
  const capabilities = {};
  for (const cap of HOST_CAPABILITIES) {
    capabilities[cap] = hostCapabilityEntry({ repositoryRoot, known, observation, cap });
  }
  return capabilities;
}

function hostCapabilityEntry({ repositoryRoot, known, observation, cap }) {
  const declared = known?.declared?.[cap];
  const proven = provenCapabilityEvidence(repositoryRoot, known, cap);
  let confidence = 'unverified';
  let evidence = [];
  if (proven.length > 0) {
    confidence = 'proven';
    evidence = proven;
  } else if (declared !== undefined && observation.hostObserved) {
    confidence = 'documentation';
    evidence = [
      ...observation.markersPresent.map((m) => `marcador ${m}`),
      ...observation.envPresentNames.map((v) => `ambiente ${v} (só o nome)`),
      ...(observation.explicit ? ['declarado pelo dono (--ide)'] : []),
    ];
  }
  const value = capabilityValue(confidence, declared);
  return {
    value, confidence, evidence,
    ...(value === true && confidence === 'proven' ? {} : { safePath: SAFE_PATH[cap] }),
  };
}

/** Linhas do perfil p/ preview/sucesso do init e doctor. */
function capabilityLabel(value) {
  if (value === null) return '?';
  return value ? 'sim' : 'não';
}

export function hostProfileLines(profile) {
  if (!profile) return [];
  if (!profile.host) {
    const candidates = profile.candidates?.length ? ` (candidatos: ${profile.candidates.join(', ')})` : '';
    return [`Sonda do ambiente: host não confirmado${candidates} — nenhuma capacidade presumida, caminho seguro em tudo; perfil local fora do commit.`];
  }
  const parts = HOST_CAPABILITIES.map((cap) => {
    const c = profile.capabilities[cap];
    const label = { proven: 'provado', documentation: 'documentação', unverified: 'não verificado' }[c.confidence];
    return `${cap}=${capabilityLabel(c.value)} (${label})`;
  });
  return [`Sonda do ambiente ${profile.host}: ${parts.join(' · ')} — perfil só nesta máquina (.harness/local.json, fora do commit); não verificado usa caminho seguro.`];
}
