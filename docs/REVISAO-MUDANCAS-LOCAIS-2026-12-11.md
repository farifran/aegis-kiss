# Revisão das mudanças locais de 2026-12-11 — para análise externa

Documento preparado em 2026-12-13 para um modelo/revisor superior comparar e
analisar estas mudanças antes de qualquer merge. As mudanças foram feitas
sobre o commit-base `bd77068d`, embora o `main` remoto já tenha avançado 2
commits além dele. A árvore desta branch é base + mudanças, então a
comparação `bd77068d...revisao/mudancas-locais-2026-12-11` mostra só estas
mudanças; a comparação contra o `main` atual também mostra, nos arquivos
tocados, a ausência dos 2 commits novos — isso é esperado e não é regressão
a aprovar. Quem aprovar precisa depois rebasear/mesclar sobre o `main`
atual resolvendo os conflitos nos arquivos tocados.

Critério do dono do projeto (Rafael): Aegis incrível sem sobre-engenharia,
KISS na medida do possível; ideia só fica se a melhoria for justificada e
testada; redução só entra se provar que não muda a eficiência.

## Verificação

- Suíte completa local: **121/121 testes passando** (reconfirmado em
  2026-12-13, exit 0).
- Checks novos também exercitados contra o projeto real governado (Askesis),
  não só contra fixtures.

## O que mudou e por quê

### 1. Checks mecânicos para 4 regras antes só declaradas

Problema: o `ARCHITECTURE.md` de um projeto governado podia declarar regras
que nenhum mecanismo verificava — governança no papel. Quatro regras reais do
Askesis estavam descobertas.

- Novo `lib/lib/architecture_guards.mjs` (344 linhas) com guardas diff-only:
  - `DEPENDENCY-FREEZE`: manifesto de dependências alterado no diff falha;
    exceção explícita via `--allow-outside` passa.
  - `LAYERED-ARCHITECTURE`: extrai as camadas da própria regra declarada e
    barra import que viola a direção (ex.: UI→Infra, Domínio→Infra);
    linha legada não adicionada não conta.
  - `ENCRYPTED-SYNC` (**parcial**): `fetch` fora da camada de infra falha;
    cripto fora do worker falha; digest não é flagrado. Parcial porque não
    prova criptografia correta, só fronteiras de uso.
  - `NO-EMPTY-CATCH`: `catch {}` e `.catch(() => {})` vazios no diff falham;
    catch com corpo passa; legado não conta.
- `lib/lib/product_checker.mjs`: liga os guardas ao checker. Regra ausente do
  `ARCHITECTURE.md` ⇒ check não roda (opt-in pela declaração, sem custo para
  quem não declarou).
- `lib/lib/project_onboarding.mjs`: `aegis status` passa a reportar a
  cobertura real de cada regra (covered/partial/uncovered), para o humano ver
  o que é mecanismo e o que é só texto.
- Testes: `test_architecture_guards.test.mjs` (7 testes) +
  ajuste em `test_discovery_and_cli.test.mjs`; `package.json` inclui os
  testes novos na suíte.

Por que recomendado: fecha o buraco "regra declarada ≠ regra verificada" sem
novo subsistema — reusa o checker e o parser de regras existentes, diff-only
para não punir dívida legada.

### 2. Regras padrão no `ARCHITECTURE.md` do próprio Aegis

- `ARCHITECTURE.md`: seção "Regras padrão do Aegis" com 5 das 8 regras
  universais (PRODUCT-BOUNDARY, NO-EXPLICIT-ANY, NO-EMPTY-CATCH,
  NO-NON-NULL-ASSERTION, NO-SILENT-FALLBACK). VANILLA-FIRST e
  DETERMINISTIC-TIME ficaram fora por já estarem cobertas por
  ZERO-RUNTIME-DEPS e DETERMINISTIC-OUTPUTS; NO-UNSAFE-HTML não se aplica a
  CLI sem DOM. Total: 12 regras.
- `lib/lib/architecture_rules.mjs`: ajuste de 1 linha para reconhecer as
  novas regras.
- `README.md`: parágrafo "Regras padrão do `init` (TS e Python)".

Por que recomendado: o Aegis deve governar a si mesmo com o mesmo padrão que
impõe; e regra de padrão correto não se pergunta ("não faz sentido perguntar
se quer programar errado").

### 3. Perguntas do `init` com explicação, recomendado e opção própria

- `lib/lib/project_onboarding.mjs` (parte): cada pergunta de `init` expõe
  `explanation` (por que importa, o que muda de cada lado), `recommended` +
  `recommendedReason`, e opção `custom` — o humano escreve a própria regra no
  formato do `ARCHITECTURE.md`; `--answers` valida fail-closed com o parser
  (ID válido, severidade válida, texto não vazio, sem duplicado) e rejeita
  fora do formato. O modelo nunca redige a regra customizada.
- `README.md`: documenta o formato `custom`.
- Testes: `test_init_questions.test.mjs` (4 testes), incluindo custom
  inválida falhando fechado e perguntas antigas sem custom funcionando.

Por que recomendado: pergunta sem contexto vira chute; com explicação +
recomendado + saída própria, a decisão é do humano e fica registrada.

## Riscos e limitações honestas

- `ENCRYPTED-SYNC` é parcial: fronteira de uso, não prova de criptografia.
- Guardas são diff-only: dívida legada invisível até ser tocada (decisão
  deliberada, mas é um limite).
- `LAYERED-ARCHITECTURE` depende de parsear a regra declarada; formato fora
  do esperado pode gerar falso negativo silencioso.
- Falsos positivos possíveis em padrões textuais (empty-catch, fallback) —
  revisar os regex/AST dos guardas com olhar adversarial.

## Pendências conhecidas (não nesta branch)

1. **Decisão aberta**: regras padrão viram implícitas (sempre ligadas,
   opt-out registrado em `project.json`) e o `ARCHITECTURE.md` guarda só
   regras do projeto + uma linha apontando para `aegis status`? Hoje a regra
   precisa existir no arquivo para o check rodar — se o mecanismo cobre, a
   linha no arquivo é ruído? Proposta registrada, decisão do Rafael pendente.
2. **Discrepância do gerador**: `init` ainda emite o guarda-chuva
   `STRICT-TYPES` em vez das 8 regras separadas, e não emite
   `NO-SILENT-FALLBACK`. Alinhar — ou fica moot se (1) for adotado.
3. **Sem check mecânico ainda**: `NO-SILENT-FALLBACK` e `DATA-MIGRATION`
   (regras reais do Askesis).
4. **Descoberta de características faltantes**: desenho pronto (ler docs de
   arquitetura em qualquer nome + sinais de código com ≥2 evidências +
   cruzamento docs×código), implementação não feita.
5. Publicação npm indecisa; hoje instalação é git-pin.

## Perguntas concretas para o revisor

1. Os 4 guardas aprovam algo que deveriam barrar, ou barram algo legítimo?
   Aponte casos concretos (falso positivo/negativo) por guarda.
2. Regras padrão implícitas vs explícitas no `ARCHITECTURE.md`: qual desenho
   é mais KISS sem perder auditabilidade? O opt-out em `project.json` basta
   como registro?
3. A discrepância do `init` (STRICT-TYPES guarda-chuva, sem
   NO-SILENT-FALLBACK) deve ser corrigida no gerador ou absorvida pela
   decisão (2)?
4. O que aqui é sobre-engenharia cortável sem mudar eficiência? Seja
   específico: arquivo/função e o que se perde ao cortar.
5. A cobertura parcial de ENCRYPTED-SYNC declarada como "partial" no
   `aegis status` é honesta o bastante, ou induz confiança indevida?
6. Ordem recomendada para as pendências 1–4, dado o critério KISS?
