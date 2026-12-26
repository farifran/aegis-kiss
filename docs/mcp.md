# Aegis MCP — observe/act como ferramentas

Adaptador fino e sem dependências sobre o protocolo caixa-preta: o modelo
chama `aegis_observe` (estado + única ação legal + schema) e `aegis_act`
(executa só essa ação, com `action`/`revision`/`payload` estruturados), sem
montar shell/heredoc e sem ler internos do Aegis. `actor=done` é terminal.
A CLI (`aegis observe`/`aegis act`) continua fallback idêntico.

Ação composta: `aegis_act` aceita `then:[{action,payload}]` para encadear
passos já decididos numa chamada (ex.: `start`+`submit_decision`,
`close`+`attest_diff_review`+`close`). Cada passo revalida estado e gates;
a cadeia para em erro, ator humano (`human_seal`/`configure_reviewer`) ou
ação seguinte ilegal, sem desfazer passos válidos.

Servidor stdio: `aegis-mcp` (bin do pacote) ou, neste repo,
`node bin/aegis_mcp.mjs`. O root é o cwd do processo (ou `AEGIS_ROOT`).

## Instalação (comando único)

`aegis init --yes` já faz tudo: gera os artefatos do projeto, detecta as
IDEs instaladas (OpenCode em `~/.config/opencode/`, Codex em `~/.codex/`,
Antigravity em `~/.gemini/antigravity/`) e configura a entrada MCP `aegis`
em cada uma — merge preservando o resto da config, backup
`<arquivo>.bak-aegis-<n>` antes de atualizar, idempotente.
`aegis init --dry-run` mostra o plano MCP sem gravar; `--no-mcp` pula esta
etapa. Depois, reinicie a IDE.

Reparo/remoção sem rodar o init de novo:

```bash
aegis install-mcp              # detecta e pede confirmação [s/N]
aegis install-mcp --dry-run    # só o plano
aegis install-mcp --yes        # aplica sem confirmação
aegis install-mcp --ide codex --yes   # força uma IDE (cria a config)
aegis install-mcp --uninstall --yes   # remove só a entrada aegis
```

Config com comentários (JSONC) não é editada automaticamente: o comando
avisa e não sobrescreve; use os blocos manuais abaixo nesse caso.

## OpenCode (`opencode.json`)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "aegis": {
      "type": "local",
      "command": ["npx", "-y", "-p", "@farifran/aegis", "aegis-mcp"],
      "enabled": true
    }
  }
}
```

## Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.aegis]
command = "npx"
args = ["-y", "-p", "@farifran/aegis", "aegis-mcp"]
```

## Antigravity (`mcp_config.json`)

```json
{
  "mcpServers": {
    "aegis": {
      "command": "npx",
      "args": ["-y", "-p", "@farifran/aegis", "aegis-mcp"]
    }
  }
}
```

Uso local sem publicar: troque o comando por
`node /caminho/para/aegis/bin/aegis_mcp.mjs` (OpenCode: lista
`["node", "/caminho/para/aegis/bin/aegis_mcp.mjs"]`).


## ask_user (incerteza pré-contrato)

No estado `submit_decision`, `action.alternatives` projeta `ask_user` direto (1 rodada, máx. 3 perguntas, gatilhos `material_gap|high_risk|irreversible`). Cada pergunta traz `assumption`, `challenge`, `consequence`, `evidence` (`UNKNOWN:` / `CONFLICT:`), `options` (mín. 2), `recommended`, `recommendedReason` e `default`. Depois o envelope passa a `answer_questions` (ator humano) e a resposta entra em `decisions`, dentro do digest do contrato. A cadeia composta para em `ask_user`/`answer_questions`.

## Host: pré-injeção e preservação de cache

O hook `PreInvocation` (Antigravity, apenas `invocationNum === 0` via
`injectSteps`), `UserPromptSubmit` (Claude Code,
`hookSpecificOutput.additionalContext`) ou plugin OpenCode pré-injeta
brief + envelope vigente (`[AEGIS_ENVELOPE] {...}`): o host já executou
`observe`+`start` antes do 1º turno, então o modelo executa
`submit_decision` direto, sem gastar chamadas de governança (no Cursor,
`beforeSubmitPrompt` e `preCompact` não suportam injeção de contexto,
então o adaptador usa só `preToolUse` + `stop` e o modelo inicia via
MCP/CLI). Não reescreva nem substitua envelopes antigos no histórico já
enviado: mutar turnos passados invalida o prefixo de *prompt caching*
dos provedores e pode encarecer a fatura real. Para manter o custo baixo
sem quebrar cache, o Aegis emite envelopes compactos na origem e omite
schemas repetidos em `mcp_server.mjs`.
