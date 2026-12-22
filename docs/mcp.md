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

No estado `submit_decision`, `action.alternatives` projeta `declare_gap` (preferido) e `ask_user` direto (fallback), 1 rodada, máx. 3 perguntas. O implementador declara lacuna material + default que executaria + evidence + consequence; o sistema projeta `formulate_questions` com ator `question_agent` — agente separado, advogado do diabo, que desafia cada assumption e entrega options (incluindo o default), recommended com razão e consequence, sem deriva de assumption/default/evidence declarados. Se o agente estiver indisponível, `source=fallback` com `fallbackReason` obrigatório; a origem fica na proveniência selada (`humano via agente-perguntas:` / `via fallback:`). Depois o envelope passa a `answer_questions` (ator humano) e a resposta entra em `decisions`, dentro do digest. A cadeia composta para em `declare_gap`/`formulate_questions`/`ask_user`/`answer_questions`. Alto risco/irreversível é gatilho recomendado pelo sistema mesmo sem declaração do modelo. Quem instancia o agente de perguntas é o host/IDE (sessão/modelo separado); o Aegis governa o protocolo, não chama modelo nenhum.

## Host: pré-injeção e stub de histórico

O hook `UserPromptSubmit`/plugin OpenCode pré-injeta brief + envelope
vigente (`[AEGIS_ENVELOPE] {...}`): o host já executou `observe`+`start`
antes do 1º turno, então o modelo executa `submit_decision` direto, sem
gastar chamadas de governança. Envelope antigo é governança consumida:
hosts que controlam o histórico devem substituir envelopes substituídos
(e os argumentos do `aegis_act` que os consumiu) por stub compacto,
mantendo íntegro só o vigente — helper puro em
`lib/lib/host_history.mjs` (`stubSupersededEnvelopes`, mensagens
OpenAI-style). Sem stub, o histórico reenvia cada envelope a cada turno
e a governança custa prompt repetido, não decisão.
