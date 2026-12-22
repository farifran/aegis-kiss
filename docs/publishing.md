# Publicação no npm — estado, tamanhos e bloqueios

Documento de repo (não vai no tarball). Medido em 2026-12-22 a partir de `deb49e6`.
**Nada foi publicado.** `npm view @farifran/aegis` retorna 404 e esta máquina não
está autenticada no npm (`npm whoami` → ENEEDAUTH).

## Tamanhos medidos (`npm pack --dry-run --json`)

| | packed | unpacked | arquivos |
|---|---:|---:|---:|
| antes (`deb49e6`) | 277.823 B | 1.059.803 B | 61 |
| depois (viewer + cortes) | 278.237 B | 1.063.522 B | 59 |

Cortes provados seguros (nenhum código lê esses caminhos do pacote; links do
README viraram URLs absolutas do GitHub):

- `docs/` (−5.463 B unpacked) — documentação vive no GitHub.
- `.opencode/plugins/aegis-brief.js` (−148 B) — shim de dogfooding deste repo;
  o shim instalado aponta direto para `aegis-brief.mjs`, que continua no pacote.

Adições: `lib/lib/viewer.mjs` (+6.563 B, comando `aegis view`), metadados do
`package.json` e texto do README. Saldo: **+414 B packed** — o viewer custa mais
do que os cortes economizam; não há corte adicional provado sem perder função
(os 47 módulos de `lib/lib/` são todos alcançáveis a partir dos bins/adaptadores,
incl. `node_test_reporter.mjs` via caminho em `product_checker.mjs`).
`README.en.md` continua no tarball mesmo fora de `files`: o npm inclui
`README*`/`LICENSE`/`package.json` sempre.

## O tamanho que importa é o da instalação, não o do tarball

Instalação limpa do tarball num projeto temporário (2026-12-22): **113 pacotes,
59 MB em `node_modules`, ~37 s**, dos quais o próprio `@farifran/aegis` é 1,2 MB.
O peso vem das dependências: `typescript` (~23 MB), `@esbuild/*` via `tsx`
(~11 MB), `@typescript-eslint/*` (~7,3 MB), `eslint` (~5 MB). Aviso observado:
`eslint@9.39.5` resolvido por `^9.0.0` já está **deprecated** no registry.

Alavancas possíveis (nenhuma implementada — exigem decisão e prova):

1. `typescript`/`eslint`/`typescript-eslint`/`@eslint/js` como
   `peerDependencies` opcionais: corta a maior parte dos 59 MB para quem já os
   tem, mas quebra o zero-config em projeto Python/sem deps (o loader de
   TypeScript já degrada explicitamente; o `eslint.config.js` do pacote importa
   `@eslint/js` e `typescript-eslint` a partir da localização do pacote).
2. `tsx` opcional: só é usado para rodar testes TS do produto
   (`--import tsx` em `product_checker.mjs`); sem ele, esse passo precisa
   degradar explicitamente, nunca silenciosamente.
3. Atualizar `eslint` para a major suportada e revalidar a config universal.

## Bloqueios para publicar (nesta ordem)

1. **Conta/escopo npm**: confirmar que o usuário npm `farifran` (ou org) existe e
   é do Rafael — o escopo `@farifran` precisa pertencer a quem publica.
2. **Autenticação + 2FA**: `npm login` na máquina de publicação; publicação de
   pacote público scoped normalmente exige OTP/2FA.
3. **Identidade git**: commits recentes do remoto ainda saem como
   `Your Name <you@example.com>`; corrigir na origem antes de qualquer push/tag
   de release (o `author` do `package.json` já está correto).
4. **Versão**: `0.1.0` é publicável como pré-1.0; decidir se a primeira
   publicação sai como `0.1.0` ou com tag `next` até validar em projeto real.
5. **Provenance** (opcional, recomendado): publicar via GitHub Actions com
   `--provenance` exige repo público e workflow com `id-token: write`.

## Checklist de publicação (quando autorizado)

```bash
npm whoami                      # conta certa, escopo @farifran
npm pack --dry-run              # conferir lista/tamanho do tarball
npm publish --access public     # prepublishOnly roda a camada unitária rápida
npm view @farifran/aegis        # confirmar registro
# smoke em projeto limpo: npm i -D @farifran/aegis && npx aegis init --yes && npx aegis view
```

`exports` expõe só `./package.json`: é pacote de CLI (`bin: aegis, aegis-mcp`),
sem entrypoint de biblioteca prometido pré-1.0. Adaptadores carregam por caminho
de arquivo dentro de `node_modules`, o que `exports` não afeta.
