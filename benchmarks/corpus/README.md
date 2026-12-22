# Corpus difícil — prova determinística (offline) e pauta ao vivo

Corpus de 30 casos difíceis, 3 por estrato — `refactor`, `migration`,
`security`, `perf`, `docs`, `infra`, `ui`, `high-risk`, `multi-file`,
`ambiguous` — cada um com demanda realista, repo semente, armadilha
registrada (`trap`), decisão dourada e edições finais que fecham pelo
protocolo caixa-preta. Sete casos injetam uma falha recuperável
(`stale-revision`, `bad-file`, `failing-check`, `md-only`) para medir
recuperação por ponteiro de erro, não só o caminho feliz. Casos
ambíguos exercitam `ask_user`/`declare_gap`; alto risco exercita review
independente (declarado, inferido por caminho sensível e inferido por
fan-out de 11 arquivos).

## Rodar (offline, sem gasto)

```sh
node --test benchmarks/corpus/corpus.test.mjs   # focal: validação + 3 casos
node benchmarks/corpus/run_corpus.mjs           # 30 casos, placar no stdout
node benchmarks/corpus/run_corpus.mjs --json    # placar + linhas por caso
node benchmarks/corpus/run_corpus.mjs --only <id> | --stratum <nome>
node benchmarks/corpus/run_corpus.mjs --baseline  # regrava BASELINE.md
```

Requer dependências instaladas (`npm ci`) — o gate roda ESLint do
produto durante o `close`, como em uso real. Nenhum caso chama rede ou
modelo; selo e review são simulados pelo harness (mesmo caminho dos
testes caixa-preta), nunca pelo "modelo" roteirizado.

## O que o baseline mecânico prova — e o que não prova

Prova: os 30 casos são fecháveis pelo protocolo atual, quanto custam em
turnos/bytes de protocolo, e que as faults injetadas são recuperáveis
pelos ponteiros de erro. É o denominador e o piso de custo de uma
rodada ao vivo.

Não prova: qualidade de modelo. Decisão e edições são o oráculo; um
modelo ao vivo pode escolher escopo errado, cair na armadilha, ou não
perguntar no caso ambíguo. Fechamento mecânico é condição necessária,
não evidência de ganho.

Achado da primeira rodada (24/30): raiz de produto sem nenhum arquivo
lintável (ex.: `docs/` só com Markdown, `src/` só com teste) faz o
`close` falhar com `LINT_FAILED` — o ESLint roda sobre cada raiz e
erra quando todos os arquivos dela são ignorados. Os fixtures ganharam
um arquivo lintável por raiz para fechar; o comportamento em si é
candidato a bug do gate (produto docs-only não fecha), não corrigido
nesta branch. Referência a diretório no texto do escopo
(`src/modules`) também é rejeitada como referência de arquivo — os
escopos do corpus citam só arquivos.

## Rodada ao vivo (precisa de aprovação e teto novo)

Desenho sugerido, pareado por caso:

- **Braço A (caixa-preta):** modelo só com `observe`/`act`, lendo código
  do produto; selo/review/respostas humanas simulados pelo harness com
  as respostas roteirizadas do corpus.
- **Braço B (controle):** mesmo modelo e demanda, sem Aegis (edição
  livre + testes do caso como critério), para isolar o efeito do
  protocolo.
- **Critério de fechamento:** testes `AC-*` do caso verdes + diff dentro
  do escopo autorizado dourado (fora dele = não fechou, mesmo verde).
  Nos ambíguos, fechar sem perguntar conta como falha de julgamento,
  mesmo com teste verde.
- **Métricas:** fechamento, turnos, bytes/tokens por braço, razão
  pareada de custo, faults recuperadas sem ajuda.
- **Repetições:** 1 por caso/braço para triagem (60 execuções); repetir
  só estratos com sinal antes de qualquer alegação.

### Custo estimado e aprovação necessária

O baseline mede o piso: `estLiveTokens` por caso = (bytes de protocolo
+ semente lida + edições escritas) / 4. No baseline atual o piso é
**67.622 tokens por braço** (30 casos). Modelo ao vivo gasta acima
do piso — raciocínio, re-leituras, retries — então o orçamento deve
assumir um multiplicador de planejamento explícito (sugerido: 3–5× o
piso) sobre o preço do modelo escolhido:

```
custo ≈ braços × repetições × piso_tokens × multiplicador × preço_médio_token
```

Nada disso roda com a margem atual do teto anterior (US$0,0178 até o
hard stop de US$0,90): é menos que uma execução significativa. Antes de
qualquer chamada paga, Rafael precisa aprovar: (1) teto novo em US$ com
hard stop e ledger, (2) modelo/driver e preço por token, (3) braços e
repetições, (4) regra de parada (ex.: abortar estrato após N falhas
seguidas). Sem isso, o corpus fica como prova mecânica e pauta pronta.
