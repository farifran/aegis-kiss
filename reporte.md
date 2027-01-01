# Relatório: fatiamento, revisão fail-closed e varredura genérica

Data do relatório: 1º de janeiro de 2027.

Este documento reúne o problema, as soluções propostas, as medições já feitas fora deste ambiente e o que ainda falta verificar. Os números de Askesis, tokens, custo e tempo vêm dessas medições externas. O que não foi medido está dito como não medido. Os resultados de lint, `tsc` e testes desta branch foram obtidos neste checkout e estão na seção final.

Branch: `relatorio/fatiamento-2027-01-01`  
Base: `main` em `9ce3e139bac8481ead1b8279b9a6c1df80bb15cf`  
Sem merge na `main` e sem pull request para a `main`.

## Como esta branch foi montada

Três commits, nesta ordem:

1. `7c4768164bcd131b3dbf8735bd72120ccbd37c35` — squash do PR [#393](https://github.com/farifran/aegis-kiss/pull/393), head `34655cecbbb33355df054a67fe3e295c69957468` (`cursor/review-failclosed-fixes-7d4a`). A árvore deste commit coincide com esse head.
2. `399b0fd4af07620532e8140e5ddb5374293aa7f8` — squash do PR [#399](https://github.com/farifran/aegis-kiss/pull/399), head `6ffbdfd4a1b6c5a8d895b4facda746ef0d836206` (`cursor/varredura-generica`).
3. Commit só de documentação com este `reporte.md`. O SHA desse commit é o `HEAD` da branch depois do push.

O PR #399 tem base `experimento/fatiamento-lint-2027-01-01` (`7210483617d8ae4961b931238164fb4d374fc430`), não a `main`. O squash do commit 2 aplicou o diff de `6ffbdfd4` contra a `main`, então entraram também:

- o fatiamento de demanda da branch de experimento (`lib/lib/demand_slicing.mjs`, ajuste em `lib/lib/restored_draft.mjs`);
- os passes determinísticos das faixas que o motor de varredura importa: `lint_batch.mjs`, `lint_pipeline.mjs`, `checker_pass.mjs` e os testes correspondentes;
- o registro da faixa lote em `docs/ciclo-fatiamento-lint-lote.md`.

O motor em `lib/lib/sweep/deterministic.mjs` importa `runLintPipeline`. O motor em `lib/lib/sweep/engine.mjs` importa `budgetGuard` e `planSlices` de `demand_slicing.mjs`. Sem esses arquivos o comando `./aegis sweep` não funciona.

### Conflitos com o commit 1

A base comum de `34655ce` e `6ffbdfd4` é a `main` `9ce3e139`. Os dois lados alteraram três arquivos:

| Arquivo | Resolução |
| --- | --- |
| `lib/lib/cli_args.mjs` | Merge automático. Ficou a refatoração de `parseInitArgs` do #393 e a linha de ajuda do `sweep` do #399. |
| `lib/aegis_cli.mjs` | O handler `sweep` e o import de `executeSweepCommand` entraram no merge. No conflito da mensagem `unknown_command`, ficou a variável `demand` do #393 e a lista de comandos passou a incluir `sweep`. |
| `package.json` | Ficaram `test`, `aegis:test`, `test:full` e `prepublishOnly` apontando para `tools/run-tests.mjs`, e o script `typecheck` do #393. O `test:fast` ficou com a lista do #399, que acrescenta `demand_slicing`, `sweep`, `lint_pipeline` e `test_file_pass`. |

Além do conflito textual, `tools/run-tests.mjs` recebeu esses quatro arquivos de teste. O #393 fez da suíte completa uma lista única; o #399 só os tinha colocado em `test:fast`. Sem essa inclusão, `npm test` e o CI não executariam a varredura.

## Problema

O Aegis executa demandas com subagentes e janelas de contexto novas. O robô usado nas medições foi o OpenCode Go, modelo `glm-5.3`. Demandas que precisam varrer o sistema inteiro eram lentas e ineficientes.

O caso de teste foi zerar os avisos de lint do Askesis (`farifran/askesis`) no estado pré-lint, commit `86a34935` (pai de `8d528d5` na branch `aegis-validation`):

- 329 avisos, 0 erros, 43 arquivos;
- 319 `no-explicit-any`, 8 `innerHTML` restrito, 2 `eslint-disable` sem uso;
- `tsc` verde;
- suíte 678/678.

Critério de sucesso: lint 0/0, `tsc` do app e dos testes verde, 678/678, até 3.012.532 tokens e cerca de US$ 0,40, em até 840 s ponta a ponta.

Regras: nunca afrouxar regra de lint, editar config, adicionar `eslint-disable`, pular teste ou forjar selo humano.

O lote original deixava 127 avisos em cerca de 96 s. Um codemod seguinte deixava 122. O script do lote original nunca foi commitado e se perdeu.

O objetivo real, segundo Rafael, é que qualquer demanda que precise procurar em todo o sistema rode de forma eficiente. O lint é só o teste.

## Revisão e PR #393

Cinco falhas reais foram encontradas e corrigidas com teste:

1. O `close` aprovava com `syntaxProbe` inválido. Agora falha com `PROBE_CONFIG_INVALID` ou `PROBE_CASE_UNMATCHED`.
2. Demanda acima de 4 KB perdia as perguntas do Detector. O hash agora usa o texto original.
3. O probe caía em `mod.default`. Agora só usa `default` quando isso é pedido. O `node --check` ganhou timeout de 10 s e ambiente sanitizado.
4. Não havia CI, e `npm test` pulava 5 arquivos. A lista única ficou em `tools/run-tests.mjs`, com workflow em Ubuntu e Windows.
5. Os links do README quebravam no pacote npm. Passaram a ser absolutos.

O mesmo PR corrigiu 12 erros de lint, avisos, `tsc` e testes que já existiam na `main`, sem afrouxar regra.

CI: Ubuntu verde. O Windows foi adicionado ao CI. Em `d502d58` falharam 41 testes: spawn de shims de `node_modules/.bin` e de scripts com shebang sem shell, e nomes de fixture que o NTFS recusa (`bad\nname.txt` e `repo:colon`). O head `34655ce` corrigiu parte, mas o Windows ainda falhava quando o trabalho foi parado a pedido do Rafael. O PR #393 não foi mergeado.

## Ciclo com 5 faixas paralelas

PRs #394 a #398, base `experimento/fatiamento-lint-2027-01-01`:

| Faixa | PR | Resultado medido |
| --- | --- | --- |
| A, contexto | #394 | 136 avisos após 10 iterações |
| B, chamadores | #396 | 95 avisos |
| C, tipos do projeto | #398 | 87 avisos em `ea831c2`. Uma iteração foi descartada porque o passe levou 340,2 s contra 19,8 s do lote e corrompeu `habits` em `AppStateStateits` ao deslocar offsets na inserção de imports (668/678). Depois o passe foi otimizado para 37,9 s, indexando só tipos do projeto. |
| D, lote | #397 | Reconstruiu o lote 329→170 e publicou a base combinada `fa9f7fe6` em 96 avisos, 221,8 s. |
| E, testes | #395 | 89 avisos sobre a base combinada. |

O lote precisa de heap maior (`--max-old-space-size=6144`).

## Medições com robô real

Runners locais, antes do modo genérico.

A primeira tentativa com `glm-5.3` e reasoning padrão gastou toda a saída em raciocínio: 5 chamadas, 110.023 tokens, US$ 0,10, zero correções. A correção foi `reasoning_effort` low, `json_object` e `max_tokens` 16384.

### Medição 1 (base A `6580139`)

329→136 no passe determinístico (129 s)→26 depois do robô. Total 595,8 s; 61 chamadas; 390.803 tokens; US$ 0,185; `tsc` e 678/678 verdes.

### Medição 2 (base C `ea831c2`)

329→96→87→37→15. Determinístico 244,0 s, robô 312,2 s (2 rodadas), prova 15,1 s, total 571,2 s (sem intervalos manuais). 50 chamadas, 382.227 tokens, US$ 0,177 de allowance (lista US$ 0,589).

Uma edição em `services/cloud.ts` quebrou `services/analysis.test.ts` e o runner reverteu a leva inteira. As respostas foram recuperadas manualmente. Dividir `cloud.ts` em subunidades de cerca de 8 pontos levou de 22 para 8.

Restaram 15:

- `services/cloud.ts`: 8 (TS18046 ao trocar payload para `unknown`);
- `i18n.test.ts`: 3 (valores inválidos intencionais, TS2322);
- `services/persistenceRecovery.test.ts`: 3 (TS2322);
- `services/selectors.ts`: 1 (TS2322).

Houve 0 `eslint-disable` e 0 `@ts-*`. Foram adicionados 68 `as unknown as` no diff total (14 do robô, todos em testes). O robô trocou dois `template.innerHTML` em `render/dom.ts` por `DOMParser.parseFromString`: os testes passaram, mas isso precisa de revisão humana por ser sanitização contra XSS.

## Modo de varredura genérico (PR #399)

O Aegis passa a rodar sozinho, sem runner manual. A demanda em JSON declara detector, passe determinístico opcional, prova, orçamento e paralelismo.

Demandas incluídas:

- `lint-no-explicit-any`;
- `tsc-no-unchecked-indexed-access` (428 erros em 56 arquivos, sem passe determinístico).

### Rodada 1 (`733bf478`)

Lint 327→82→46 em 775,7 s (determinístico 240 s, robô 512 s, prova 17 s), 39 chamadas, 213.531 tokens, US$ 0,113 de allowance, 678/678. `cloud.ts` foi agrupado com dependentes e não dividido (22 restantes).

O `tsc` quebrou após 547 s com `Unexpected end of JSON input` e não gravou relatório. Ficaram 150 pontos no disco, 62 asserções `!` adicionadas, e as métricas se perderam.

### Correções (`93769cde`)

JSON vazio ou truncado não derruba a varredura. O relatório parcial passa a ser sempre gravado. O stdout do filho é lido de arquivo. Arquivo grande também é dividido dentro de grupo. Asserção `!` nova é rejeitada na demanda de `tsc`.

### Rodada 2 (`93769cde`)

Lint 327→82→33 em 904,7 s, acima do teto de 840 s (determinístico 233,1 s, robô 647,3 s, prova 16,2 s). 43 chamadas, 268.292 tokens, US$ 0,155 de allowance (lista US$ 0,301), 678/678. `cloud.ts` foi dividido em 3 fatias (8/8/6), e as 3 foram revertidas (22 restantes). Houve 67 `as unknown as`. O `humanReview` de `render/dom.ts` saiu duplicado.

`tsc` 428→341 em 765,1 s (robô 735 s para só 10 unidades), 12 chamadas, 224.883 tokens. Parou em `allowance_cap_reached` porque a demanda tinha US$ 0,15, abaixo do teto de US$ 0,40. Zero `!`. A contagem divergiu: o robô registrou 58 e o detector 87. A unidade em `services/habitActions.test.ts` foi mantida mesmo subindo de 8 para 9 pontos, e o teste foi envolvido em `if (original) {`.

### Correções (`6ffbdfd4`)

- pool contínuo de concorrência, com prova serializada;
- orçamento checado antes de cada chamada;
- `stoppedReason` honesto;
- latência por chamada;
- a causa das reversões de `cloud.ts` era a prova comparar os avisos restantes do arquivo inteiro com o tamanho da fatia; agora a fatia permanece se o arquivo perdeu pontos e a prova passou;
- contexto com tipos exportados e chamadores;
- reversão isolada por fatia;
- demandas com 3.012.532 tokens, US$ 0,40 e 840 s, e flags `--budget-tokens`, `--budget-usd` e `--budget-ms`;
- unidade que aumenta pontos é revertida;
- `expect`/`assert` dentro de `if` em teste é rejeitado;
- `resolvedPoints` pela diferença do detector;
- `humanReview` deduplicado;
- mais de 10 `as unknown as` novos vai para `humanReview`.

No PR #399, `test:fast` foi reportado como 102/102. Essa contagem é a da branch original, antes da combinação com o #393.

## Soluções propostas

1. Fechar o harness: `close` e probe falham fechado, demanda longa não perde o Detector, CI e suíte única, README empacotável. Isso é o PR #393.
2. Fatiar demanda grande e atacar o lint por faixas (contexto, chamadores, tipos do projeto, lote, testes), com passe determinístico antes do robô.
3. Generalizar isso num modo de varredura: a demanda declara detector, passe, prova, orçamento e paralelismo, e o Aegis executa sem runner manual. O lint do Askesis é o caso de prova, não o único uso pretendido.

## Verificação nesta branch

Ambiente: Node v24.24.0, após `npm ci`. Os heads originais também foram conferidos neste ambiente, só para separar falha herdada de falha introduzida pelo merge.

| Checagem | Resultado nesta branch |
| --- | --- |
| `npm run aegis:lint` | Falhou. 225 problemas: 113 erros e 112 avisos. |
| `npm run typecheck` (`tsc --noEmit`) | Falhou. 265 erros `TS`. |
| `npm run test:fast` | Passou. 104 testes, 104 ok, 0 falhas. Duração 47,7 s. |
| `npm test` | Falhou. 470 testes, 465 ok, 5 falhas. Duração 536,9 s. |

Os 5 testes que falharam cobram lint e `tsc` limpos:

- `AC-1: Zero warnings, zero erros e zero supressões ESLint em todo lib/**/*.mjs ...`
- `AC-4: Integridade estática (tsc + eslint) ...`
- `checkJs regressão: produção em lib/ passa em tsc --noEmit ...`
- `Onda 2 regressão: Zero warnings, zero erros, zero supressões ESLint ...`
- `ESLint regressão: mantém erro zero em lib/ ...`

Arquivos com erro de lint nesta branch, todos vindos do trabalho de fatiamento e varredura:

| Arquivo | Erros | Avisos |
| --- | ---: | ---: |
| `lib/lib/checker_pass.mjs` | 40 | 31 |
| `lib/lib/lint_batch.mjs` | 26 | 18 |
| `lib/lib/lint_pipeline.mjs` | 17 | 25 |
| `lib/lib/sweep/detectors.mjs` | 15 | 8 |
| `lib/lib/sweep/engine.mjs` | 5 | 8 |
| `lib/lib/demand_slicing.mjs` | 4 | 14 |
| `lib/lib/sweep/deterministic.mjs` | 3 | 1 |
| `lib/lib/sweep/robot.mjs` | 3 | 3 |
| `lib/lib/restored_draft.mjs` | 0 | 1 |
| `lib/lib/sweep/index.mjs` | 0 | 2 |
| `lib/lib/sweep/integrity.mjs` | 0 | 1 |

Os erros mais frequentes são `Date.now()` implícito, `==`/`!=`, variável sem uso e complexidade. Nenhuma regra foi afrouxada para esta branch.

Conferência dos heads originais, neste mesmo ambiente:

- `34655ce` (PR #393): lint verde e `tsc --noEmit` verde.
- `6ffbdfd4` (PR #399): lint com 125 erros e 151 avisos; `tsc --noEmit` com 479 erros `TS`. A branch combinada tem menos erros de lint e de `tsc` porque o #393 já tinha corrigido falhas que existiam na `main` e que o #399 ainda carregava. Os erros que restam estão no código novo de fatiamento e varredura.

O CI Windows não foi reexecutado aqui. Esta verificação rodou em Linux.

## O que faltou verificar

- `6ffbdfd4` nunca foi medido com o robô real. A 3ª rodada foi interrompida a pedido do Rafael. Não se sabe se o lint cabe em 840 s, se `cloud.ts` agora mantém as fatias, nem quanto o `tsc` avança com US$ 0,40.
- A meta 0/0 de lint nunca foi atingida pelo modo genérico. O melhor resultado desse modo foi 33. O melhor resultado manual foi 15 em 571,2 s.
- O CI Windows do PR #393 ainda estava vermelho.
- Revisão humana pendente: `DOMParser` em `render/dom.ts` (XSS); uso extenso de `as unknown as`; o `if (original)` em `habitActions.test.ts`.
- Na rodada 2, o `npm test` local do aegis-kiss ficou 385/400, com 15 falhas que o agente reportou como pré-existentes em `733bf478`. Isso não foi confirmado de forma independente.
- O modo genérico só foi testado com 2 demandas em 1 projeto (Askesis). A generalidade para outros tipos de demanda não foi provada.
- Chave NVIDIA exposta no histórico do aegis-harness, removida do README no PR #1: a revogação não foi confirmada. Ideia pendente: modo de worktree isolado para demandas de alto risco.
- Nesta combinação, lint, `tsc --noEmit` e `npm test` falham. `test:fast` passou. A correção desses erros de lint e de tipo no código da varredura não foi feita neste relatório.
- O comportamento do `sweep` no Askesis, depois do merge com o #393, não foi remedido com o robô.

## Próximos passos sugeridos

1. Medir `6ffbdfd4` com o robô real nas duas demandas.
2. Corrigir o Windows no #393.
3. Zerar lint e `tsc` do código de fatiamento e varredura, sem afrouxar regra, para `npm test` e o CI voltarem a passar nesta combinação.
4. Decidir o merge do #393 e do #399.
5. Fazer a revisão humana dos pontos de XSS, `as unknown as` e `if (original)`.
