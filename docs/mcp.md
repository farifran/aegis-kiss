# Aegis MCP — observe/act como ferramentas

Adaptador fino e sem dependências sobre o protocolo caixa-preta: o modelo
chama `aegis_observe` (estado + única ação legal + schema) e `aegis_act`
(executa só essa ação, com `action`/`revision`/`payload` estruturados), sem
montar shell/heredoc e sem ler internos do Aegis. `actor=done` é terminal.
A CLI (`aegis observe`/`aegis act`) continua fallback idêntico.

Servidor stdio: `aegis-mcp` (bin do pacote) ou, neste repo,
`node bin/aegis_mcp.mjs`. O root é o cwd do processo (ou `AEGIS_ROOT`).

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
