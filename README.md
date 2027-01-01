# Aegis

**Sem chute: pergunta a regra, prova o código.**

Aegis é um harness local para quem programa com IA. Ele fica ao redor do Modelo de IA: o Detector de ambiguidades pergunta a regra que a demanda não escreveu, o humano sela o contrato, o Modelo de IA implementa e um gate mecânico prova o resultado antes do carimbo, deixando um Registro de evidência.

Feito para vibe coding solo e para qualquer pessoa que quer garantia sem burocracia pesada.

![Fluxo do Aegis: Demanda, Mapa do Código, Detector de ambiguidades, Selo humano, Modelo de IA, Gate e Registro de evidência](https://raw.githubusercontent.com/farifran/aegis-kiss/main/docs/assets/aegis-fluxo.svg)

## O problema

Modelo de IA erra de três jeitos silenciosos:

1. **Chuta a regra escondida** — ordem, limite, data, empate ou precedência que ninguém escreveu.
2. **Entrega código quebrado como certo** — truncado, nome não definido, teste oco.
3. **Sai do escopo** — mexe onde não foi autorizado e ninguém percebe até o retrabalho.

Skill e prompt dependem do Modelo de IA lembrar. Aegis impõe um caminho verificável.

## Como funciona

1. **Mapa do Código e rascunho preenchido** — o sistema encontra os arquivos certos do repositório e monta o contrato a partir da demanda; o Modelo de IA só corrige.
2. **Detector de ambiguidades** — um subagente isolado, de modelo diferente do Modelo de IA que implementa, lê só a demanda e o rascunho e pergunta no máximo 2 regras materiais não escritas (3, opt-in, em demanda complexa). Se está especificado, ele cala.
3. **Selo humano** — você aprova o contrato no terminal. A IA nunca se auto-carimba.
4. **Modelo de IA** — implementa dentro do escopo selado.
5. **Gate mecânico** — AST de TypeScript/JavaScript e Python, sintaxe, truncamento, probe executável, escopo git, lint, tipos e testes ligados a cada cenário do contrato. Falhou, volta com o erro concreto para reparar.
6. **Registro** — evidência resumida e auditável do que foi perguntado, aprovado, provado e entregue.

O Modelo de IA cria. O Detector pergunta a intenção. O AST confere a forma. O gate executa a prova.

**Dentro da caixa que você definiu:** o brief entrega contexto limpo — só a demanda, as diretrizes da casa (`AGENTS.md`, no espírito Karpathy/Ponytail: simplicidade, mudança mínima, nada especulativo), a arquitetura definida (`ARCHITECTURE.md`) e os caminhos nomeados pelo Mapa do Código, sem despejar exemplos que contaminam. Se o código sai da caixa — escopo, arquitetura ou diretriz — o sistema avisa antes do carimbo, não depois do retrabalho.

## O que os testes mostraram

Números de testes sintéticos próprios, com gabarito manual prévio — direção medida, não promessa de produção:

- Demandas realistas com 3 regras escondidas em texto longo: Modelo de IA capaz acertou **12 de 16** com Aegis compacto contra **4 de 16** da versão anterior, com **0 carimbos errados**. Modelo de IA fraco foi de 0 para 3 de 16, também sem carimbo errado.
- Contra concorrentes nas mesmas demandas: mesma taxa de acerto do OpenSpec, com 0 carimbos errados contra 2 e custo cerca de **14× menor** por demanda. Spec Guard não fechou nenhuma no teto de chamadas do teste.
- O que **não** ganhou nos testes e ficou fora: contrato tipado estrito, DSL obrigatória, checklist fixo e revisor opinando depois. Aegis mantém só o que a medição sustentou.

## Instalação (pré-1.0)

Requer **Node >= 22** e **git**. O pacote ainda não foi publicado no npm; gere o tarball local com identidade neste repo (`npm run pack:local` — nome com o commit, ex. `farifran-aegis-0.1.0-abcdef1.tgz`, mais o `.sha256` ao lado) e confira antes de instalar:

```bash
sha256sum -c farifran-aegis-0.1.0-abcdef1.tgz.sha256

# projeto Node/TypeScript, já ligando o Detector (preset OpenAI-compatível)
npm i -D ./farifran-aegis-0.1.0-abcdef1.tgz
npx aegis init --yes --detector <modelo-detector> --robot <modelo-que-implementa>

# projeto Python, sem criar package.json no seu repo
npm exec --yes --omit=optional --package=./farifran-aegis-0.1.0-abcdef1.tgz -- aegis init --yes
```

O `init` detecta as linguagens do projeto e grava `astLanguages` (ex.: Askesis, TypeScript/JavaScript, grava só `["typescript"]`): AST, checker, discovery, probe, testes e lint só carregam/executam recursos das linguagens selecionadas — Python não é sondado nem executado num projeto só TS, e TypeScript/ESLint/tsx (dependências opcionais) não são exigidos num projeto só Python instalado com `--omit=optional`. Comandos que você declara explicitamente (`typecheckCommand`/`lintCommand`/`testCommand`) continuam sendo seus e rodam como declarados.

O `init` detecta sua IDE (OpenCode, Antigravity, Claude Code, Cursor), instala só o adaptador dela e não sobrescreve arquivos existentes sem `--force`. `npx aegis --version` mostra versão + commit do build; `npx aegis doctor` confere ambiente, Detector e terminal do selo.

## Uso

```bash
npx aegis brief "sua demanda em linguagem natural"  # contexto compacto, 0 tokens
npx aegis apply                                     # rascunho vira contrato
npx aegis verify-contract                           # seu selo, no terminal
npx aegis close                                     # implementou? gate completo e fechamento
```

Tarefa trivial e bem especificada não precisa do fluxo inteiro: `npx aegis check --allow <arquivos>` roda só o gate. `npx aegis help` lista todos os comandos. O holdout de discovery do próprio repo roda com `npm run aegis:bench:holdout`.

O rascunho preenchido e o gate sintaxe/probe já vêm ligados: o template do contrato nasce da demanda e o `close` barra arquivo JS quebrado/truncado antes do stage. O Detector de ambiguidades é opt-in — sem config ele nunca roda, e o `doctor` avisa. O jeito curto é o preset no init (acima): adaptador OpenAI-compatível embutido, modelo do Detector sempre diferente do Modelo de IA que implementa, e a chave lida só pelo **nome** da variável de ambiente (`--detector-api-key-env`, padrão `OPENAI_API_KEY`; base com `--detector-base-url`) — o valor nunca é gravado. Na instalação, o CLI (preview e sucesso do `init`, e o `doctor`) mostra se essa env já está definida; se faltar, ele imprime o próximo passo exato no terminal onde o Aegis roda (ex.: `export OPENAI_API_KEY="<sua chave>"` no macOS/Linux, `$env:OPENAI_API_KEY="<sua chave>"` no PowerShell, depois `npx aegis doctor`). Nunca cole a chave no chat do modelo nem grave o valor em config/repo; para persistir, configure a env nas variáveis/segredos da IDE ou do sistema. Se o modelo treina com requisições, declare `--detector-trains` e o aviso fica explícito: só demanda sintética/não sensível. O preset chama a base direto (sem proxy); atrás de proxy corporativo, use o host próprio abaixo. Quem preferir host próprio continua podendo declarar o comando em `.harness/config/project.json` (recebe JSON `{model, robotModel, maxTokens, messages}` no stdin, responde o texto do modelo ou `{"content": "..."}`):

```json
{
  "ambiguityHunter": {
    "enabled": true,
    "preset": "openai-compatible",
    "baseUrl": "https://api.openai.com/v1",
    "apiKeyEnv": "OPENAI_API_KEY",
    "model": "modelo-do-detector",
    "robotModel": "modelo-de-ia-que-implementa",
    "maxQuestions": 2
  },
  "syntaxProbe": {
    "cases": [{ "file": "src/sort.mjs", "name": "ordena", "call": "sortNames", "args": [["b", "a"]], "expect": ["a", "b"] }]
  }
}
```

`maxQuestions: 3` é o teto opt-in para demanda complexa. Falha do Detector nunca bloqueia: fica registrada no Registro e o fluxo segue. Probe só executa os casos que você declarar.

## Limites honestos

- Aegis garante **processo, escopo e evidência** — não correção semântica universal. Regra que ninguém perguntou continua podendo escapar; o Detector reduz, não elimina.
- Hooks de IDE são defesa em profundidade, não sandbox nem cofre. Contenção forte exige isolamento do sistema operacional e CI.
- Em tarefa pequena já especificada, o fluxo custa mais que o Modelo de IA solto. O que você compra aí é determinismo e auditoria, não economia.
- O Detector com modelo gratuito que treina com requisições serve só para demanda sintética ou não sensível. Para código pessoal, use um modelo pago ou local, sempre diferente do Modelo de IA que implementa.

## Para quem é

Quem programa com IA e já pagou retrabalho por regra chutada ou código quebrado carimbado como certo. Se o erro custa caro — dinheiro, permissão, data, dado de cliente — a pergunta antes e a prova depois se pagam.

## Documentação

- Contrato de risco alto: [docs/contrato-risco-alto.md](https://github.com/farifran/aegis-kiss/blob/main/docs/contrato-risco-alto.md)
- MCP: [docs/mcp.md](https://github.com/farifran/aegis-kiss/blob/main/docs/mcp.md)
- Arquitetura deste repo: [ARCHITECTURE.md](https://github.com/farifran/aegis-kiss/blob/main/ARCHITECTURE.md)
- English summary: [README.en.md](https://github.com/farifran/aegis-kiss/blob/main/README.en.md)

Licença Apache-2.0.
