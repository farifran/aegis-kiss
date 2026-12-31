# Aegis

**Pergunte antes. Prove depois. Não carimbe chute.**

Aegis é um harness local para quem programa com IA. Ele fica ao redor do modelo: pergunta a regra que a demanda não escreveu, o humano sela o contrato, o modelo implementa e um gate mecânico prova o resultado antes do carimbo.

Feito para vibe coding solo e para qualquer pessoa que quer garantia sem burocracia pesada.

## O problema

Modelo de IA erra de três jeitos silenciosos:

1. **Chuta a regra escondida** — ordem, limite, data, empate ou precedência que ninguém escreveu.
2. **Entrega código quebrado como certo** — truncado, nome não definido, teste oco.
3. **Sai do escopo** — mexe onde não foi autorizado e ninguém percebe até o retrabalho.

Skill e prompt dependem do modelo lembrar. Aegis impõe um caminho verificável.

## Como funciona

1. **Rascunho preenchido** — o sistema monta o contrato a partir da demanda; o modelo só corrige.
2. **Caçador de ambiguidade** — um subagente isolado, de modelo diferente do que implementa, lê só a demanda e o rascunho e pergunta no máximo 2 regras materiais não escritas (3, opt-in, em demanda complexa). Se está especificado, ele cala.
3. **Selo humano** — você aprova o contrato no terminal. A IA nunca se auto-carimba.
4. **Gate mecânico** — AST de TypeScript/JavaScript e Python, sintaxe, truncamento, probe executável, escopo git, lint, tipos e testes ligados a cada cenário do contrato. Falhou, volta com o erro concreto para reparar. Passou, fica o ledger: evidência resumida e auditável.

O modelo cria. O caçador pergunta a intenção. O AST confere a forma. O gate executa a prova.

**Dentro da caixa que você definiu:** o brief entrega contexto limpo — só a demanda, as diretrizes da casa (`AGENTS.md`, no espírito Karpathy/Ponytail: simplicidade, mudança mínima, nada especulativo), a arquitetura definida (`ARCHITECTURE.md`) e os caminhos nomeados pelo discovery do repositório, sem despejar exemplos que contaminam. Se o código sai da caixa — escopo, arquitetura ou diretriz — o sistema avisa antes do carimbo, não depois do retrabalho.

## O que os testes mostraram

Números de testes sintéticos próprios, com gabarito manual prévio — direção medida, não promessa de produção:

- Demandas realistas com 3 regras escondidas em texto longo: modelo capaz acertou **12 de 16** com Aegis compacto contra **4 de 16** da versão anterior, com **0 carimbos errados**. Modelo fraco foi de 0 para 3 de 16, também sem carimbo errado.
- Contra concorrentes nas mesmas demandas: mesma taxa de acerto do OpenSpec, com 0 carimbos errados contra 2 e custo cerca de **14× menor** por demanda. Spec Guard não fechou nenhuma no teto de chamadas do teste.
- O que **não** ganhou nos testes e ficou fora: contrato tipado estrito, DSL obrigatória, checklist fixo e revisor opinando depois. Aegis mantém só o que a medição sustentou.

## Instalação (pré-1.0)

Requer **Node >= 22** e **git**. O pacote ainda não foi publicado no npm; instale de um tarball local gerado neste repo (`npm pack`):

```bash
# projeto Node/TypeScript
npm i -D ./farifran-aegis-0.1.0.tgz && npx aegis init --yes

# projeto Python, sem criar package.json no seu repo
npm exec --yes --package=./farifran-aegis-0.1.0.tgz -- aegis init --yes
```

O `init` detecta sua IDE (OpenCode, Antigravity, Claude Code, Cursor), instala só o adaptador dela e não sobrescreve arquivos existentes sem `--force`. Confira o ambiente com `npx aegis doctor`.

## Uso

```bash
npx aegis brief "sua demanda em linguagem natural"  # contexto compacto, 0 tokens
npx aegis apply                                     # rascunho vira contrato
npx aegis verify-contract                           # seu selo, no terminal
npx aegis close                                     # implementou? gate completo e fechamento
```

Tarefa trivial e bem especificada não precisa do fluxo inteiro: `npx aegis check --allow <arquivos>` roda só o gate. `npx aegis help` lista todos os comandos.

O rascunho preenchido e o gate sintaxe/probe já vêm ligados: o template do contrato nasce da demanda e o `close` barra arquivo JS quebrado/truncado antes do stage. O caçador é opt-in — sem config ele nunca roda. Para ligar, declare em `.harness/config/project.json` o comando do seu host que chama um modelo diferente do que implementa (recebe JSON `{model, robotModel, maxTokens, messages}` no stdin, responde o texto do modelo ou `{"content": "..."}`):

```json
{
  "ambiguityHunter": {
    "enabled": true,
    "command": ["node", "meu-host-hunter.mjs"],
    "model": "modelo-do-cacador",
    "robotModel": "modelo-que-implementa",
    "maxQuestions": 2
  },
  "syntaxProbe": {
    "cases": [{ "file": "src/sort.mjs", "name": "ordena", "call": "sortNames", "args": [["b", "a"]], "expect": ["a", "b"] }]
  }
}
```

`maxQuestions: 3` é o teto opt-in para demanda complexa. Falha do caçador nunca bloqueia: fica registrada no ledger e o fluxo segue. Probe só executa os casos que você declarar.

## Limites honestos

- Aegis garante **processo, escopo e evidência** — não correção semântica universal. Regra que ninguém perguntou continua podendo escapar; o caçador reduz, não elimina.
- Hooks de IDE são defesa em profundidade, não sandbox nem cofre. Contenção forte exige isolamento do sistema operacional e CI.
- Em tarefa pequena já especificada, o fluxo custa mais que o modelo solto. O que você compra aí é determinismo e auditoria, não economia.
- O caçador com modelo gratuito que treina com requisições serve só para demanda sintética ou não sensível. Para código pessoal, use um modelo pago ou local, sempre diferente do que implementa.

## Para quem é

Quem programa com IA e já pagou retrabalho por regra chutada ou código quebrado carimbado como certo. Se o erro custa caro — dinheiro, permissão, data, dado de cliente — a pergunta antes e a prova depois se pagam.

## Documentação

- Contrato de risco alto: [docs/contrato-risco-alto.md](docs/contrato-risco-alto.md)
- MCP: [docs/mcp.md](docs/mcp.md)
- Arquitetura deste repo: [ARCHITECTURE.md](ARCHITECTURE.md)
- English summary: [README.en.md](README.en.md)

Licença Apache-2.0.
