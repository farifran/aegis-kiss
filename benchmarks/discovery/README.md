# Benchmark do Discovery — demandas e teorias

> Runner read-only: `node benchmarks/discovery/run.mjs` (na raiz do repo).
> Não chama `./aegis brief`, não escreve `.harness/runtime/`, não modifica `scripts/`.
> Saída JSON: `observeMs`, totais e uma linha por demanda.

## Teorias em teste

| ID | Teoria | Demanda(s) | Falsifica-se com |
|---|---|---|---|
| T1 | `collectDirectCallers` (nome via AST) emite homônimos sem resolução de símbolo | D-01 | `forbiddenHits == 0` no baseline |
| T1-ctl | Controle positivo: precisão não pode derrubar referência verdadeira | D-02, D-09 | `expectedCallerHits` cai vs baseline |
| T2 | Silêncio léxico: demanda abstrata gera 0 evidência | D-04, D-06 | `excerpted > 0` sem perder determinismo |
| T3 | Recall PT→EN é a ponte de intenção (LSP não substitui) | D-03 | `recall < 1` ou `expectedCallerHits` cai |
| T4 | Filtro de aresta ingênuo derruba import via barrel (falso negativo) | D-05 | opção preserva `merge.ts:L14/L227` |
| T5 | Round-robin evita monopólio de hub (`cloud.ts`) | D-07 | `hubMaxShare` alto (ex.: > 0,6) |
| T6 | Caminho explícito força excerpt; citado-inexistente é reportado | D-08 | `notDiscoveredMet == false` |
| T7 | Prod-first: testes não poluem chamadores com produção presente | D-02, D-09 | `testCallerLocations > 0` |
| T8 | Eficiência: brief/bytes/latência comparáveis entre baseline e opções | todas | regressão sem ganho de precisão |
| T9 | `--files` estrito: `explicitFiles` não expande para termos da prosa | D-11 | `forbiddenFileHits > 0` ou `excerptPrecision < 1` |
| T10 | Silêncio léxico curto (< 3 palavras): cai limpo no mapa topográfico | D-12 | `topographyMet == false` ou `excerpted > 0` |

## Métricas por demanda

- `latencyMs` — tempo de `buildDemandBrief` (exclui `observe`, reportado à parte).
- `briefBytes` / `estTokens` (bytes/4 — estimativa, não contagem real).
- `recall` — fração de `expectedFiles` excerptados.
- `excerptPrecision` — fração de `excerptedPaths` presentes em `expectedFiles`.
- `forbiddenFileHits` — arquivos proibidos presentes em `excerptedPaths` (objetivo: 0).
- `topographyFiles` / `topographySymbols` / `topographyFnClassShare` — cobertura panorâmica e proporção de funções/classes no mapa topográfico.
- `expectedCallerHits/Total` — referências verdadeiras encontradas.
- `forbiddenHits` — falsos positivos conhecidos presentes (objetivo: 0).
- `unlinkedProxy` — locais sem aresta direta de import (proxy imperfeito: ignora barrel/aliases; **triagem, não ground truth**).
- `testCallerLocations`, `hubMaxShare`, `securityFilesFound`, `notDiscoveredMet`, `topographyMet`.

## Como validar uma opção (A/B/D/C)

1. Rode o baseline: `node benchmarks/discovery/run.mjs` → anote `totals`.
2. Implemente a opção atrás do mesmo contrato de saída (`brief.directCallers` com `symbol/definedIn/locations` `path:L#`).
3. Rode de novo e compare totais: **ganho só vale se `forbiddenHits` cair sem `expectedCallerHits` cair** (T1 sem quebrar T1-ctl/T4) e sem regressão dominante de `briefBytes`/`latencyMs`.

Pontos de integração por opção:

- **A (filtro de aresta)** — filtrar em `collectDirectCallers` (`scripts/lib/brief_renderer.mjs:107`), usando os `extractAstImports`+`resolveImportTargetPath` já existentes no arquivo. **Exige** ser barrel-aware (D-05 é o teste).
- **D (TS Checker in-process)** — substituir o casamento por nome por resolução via `checker.getSymbolAtLocation`/`getDeclarations` sobre `ts.createProgram` (typescript já é dep do harness); fallback léxico fora de TS; pinar `typescript` no cache por snapshot.
- **B (LSP)** — servidor pinado (`typescript-language-server`), timeout duro, política fail-open com fallback heurístico, `lspStatus` no brief; multi-projeto (`tsconfig.app` exclui testes/`.js`).

## Limitações conhecidas

- `L#` do ground truth deriva do snapshot de 2026-12-05; linhas derivam do skeleton e mudam com o repo — re-inspecione antes de julgar.
- `estTokens = bytes/4` é aproximação grosseira; para decisão de custo, conte tokens reais com o tokenizer do modelo alvo.
- Latência medida in-process (sem startup do CLI); E2E do `./aegis brief` é ~0,75 s.
- Este benchmark mede **precisão de chamadores e recall de arquivos**, não qualidade semântica do pacote para o frontier (isso exige julgar o brief com ground truth de tarefa).

## Governança

Benchmark é artefato de medição, não mudança de comportamento. Implementar qualquer opção toca `scripts/` (harness) e exige exceção humana explícita (`PRODUCT-BOUNDARY` [hard]) + contrato selado; novas deps exigem aprovação (`VANILLA-TS` [default]).
