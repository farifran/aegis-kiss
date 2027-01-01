# Fatiamento automático de demanda grande (2027-01-01)

## Implementado (Aegis local, commit `ee83ea3`, sem push)

- `lib/lib/demand_slicing.mjs`: mede a demanda no rascunho (arquivos +
  pontos de mudança + dependências declaradas). Pequena (≤8 arquivos e
  ≤80 pontos) vai inteira, sem cerimônia. Grande fatia sozinha em fatias
  de até 6 arquivos / 60 pontos; dependentes viajam juntos (componente
  conexo), fatia acima do teto é sinalizada, nunca dividida à força.
- Plano visível no rascunho que o humano sela (`hostOrientation`
  entrega `slicePlan` + texto), fora dos campos do contrato (o schema
  rejeita chave desconhecida — defeito achado pelo advogado do diabo),
  mas amarrado ao digest do selo; selo recalcula o digest, mutação
  pós-aceite não sela com digest velho. Selo continua humano.
- Advogado do diabo achou e foram corrigidos: plano rejeitado pelo
  contrato, caminho `./`/espaço quebrando dependência, duplicado somando
  pontos, motivo mentindo em 1 fatia, digest sem o plano, locale no
  desempate. Limite restante honesto: quem fornece pontos/dependências
  é a descoberta; demanda sem arquivos nomeados nem descoberta medida
  não tem o que fatiar, e estrela de dependência comum vai junta.
- Testes: `demand_slicing` novo no `test:fast`, **83/83 verdes**.

## Comparação inteira vs fatiada na cópia pré-lint: NÃO executada

A verificação de segurança sinalizou o conteúdo dos runners antigos do
teste de lint e mandou não executar/instalar a partir deles sem
confirmação explícita do Rafael. Por isso a comparação (cópia Askesis
pré-lint com 329 avisos, demanda inteira vs fatiada automática, custo/
turnos/tokens/suíte) ficou pendente dessa confirmação. Evidência
anterior, já medida em 2026-12-31: demanda inteira = 90 chamadas,
3.012.532 tokens, US$0,271697 de allowance, zero edições; fatiada por
arquivo concluiu 329→0 com suíte 678/678 (custo Muse não medido em
dólares, allowance conhecido ~US$0,40 no total).

Pergunta ao Rafael: confirma executar a comparação em cópias isoladas
(instalação do Aegis novo + robô forte nos dois braços) para comprovar
custo/turnos/tokens do fatiamento automático?

## Comparação executada (2027-01-01, autorização do Rafael)

Mesma demanda pré-lint (329 avisos, 43 arquivos), duas cópias isoladas,
Aegis novo (`ee83ea3`) instalado nos dois braços, robô forte `glm-5.3`,
selo não forjado, original intocado.

- **Inteira (sem fatiar), teto 40 chamadas:** 40 chamadas, 661.835 tokens,
  US$0,073156 de allowance, 108,8s. Avisos 329→324 (removeu 5). Não
  concluiu. Typecheck verde, suíte 678/678.
- **Fatiada automática (9 fatias, teto 25 chamadas/fatia):** 224 chamadas,
  4.522.233 tokens, US$0,566864 de allowance, 1.182,3s. Avisos 329→198
  (removeu 131) + 1 erro novo. Não concluiu. Typecheck vermelho, suíte
  665 testes passando com 1 arquivo de teste falhando.
  Fatias 1 (112 pontos, 1 arquivo), 8 e 9 zeraram; fatias 2–5 (60/60/42/20
  pontos, vários arquivos) removeram 0–2 avisos no teto de 25 chamadas.

Leitura honesta: por aviso removido, fatiada foi ~3,4x mais eficiente
(34,5 mil tokens/aviso contra 132 mil; US$0,0043 contra US$0,0146), mas
nenhum braço concluiu e a fatiada custou mais no total porque teve teto
maior (224 contra 40 chamadas). Fatia de vários arquivos continua grande
demais para o robô: ele explora e não edita. O que funcionou foi fatia de
1 arquivo, mesmo com 112 pontos. Próximo ajuste a testar: fatiar por
arquivo (1 arquivo/fatia) em demanda repetitiva, ou teto de pontos menor.

## Arquivo por fatia (2027-01-01, pedido do Rafael)

Ajuste: `maxFilesPerSlice` 6→1 (dependentes declarados continuam juntos,
sinalizados; demanda pequena intacta). Advogado do diabo achou razão falsa
no plano selado (demanda pequena e arquivo de 112 pontos marcados
"dependências amarradas") — corrigido com `oversizedReason`
(pontos/dependencias) e asserções; comentário marcado provisório
(demanda tipo-lint, n=1). test:fast 83/83. Commit local `d68c765`, sem push.

Cópia isolada pré-lint (329 avisos/43 arquivos), Aegis instalado, robô
forte glm-5.3, 43 fatias de 1 arquivo, teto 15 chamadas/fatia, 4 em
paralelo, parada automática ao zerar o lint da fatia, selo não forjado:

- 39/43 fatias zeraram; avisos 329→176 (removeu 153). Restaram 4 arquivos
  sem nenhum progresso no teto: 112, 26, 26 e 12 avisos.
- 314 chamadas, 2.095.096 tokens, US$0,419848 de allowance (cash US$0),
  385,5s de parede em paralelo (1.512,3s somados).
- Por aviso removido: ~13,7 mil tokens e US$0,0027 — ~2,5x mais eficiente
  que as 9 fatias multi-arquivo (34,5 mil/US$0,0043) e ~9,6x que a inteira
  (132 mil/US$0,0146). Confundidores: teto/fatia menor (15 vs 25), prompt
  focal sem typecheck por fatia, parada ao zerar, paralelismo.
- Suíte 678/678 verde, mas typecheck VERMELHO: edições de fatia trocaram
  `any` por `unknown`/tipos que não compilam (drag/swipe/rotary,
  persistence, selectors, deletion). Prova focal só de lint não basta:
  fatia precisa de typecheck focal ou fatia final de reparo de tipos.
- Arquivo grande continua travando mesmo sozinho no teto 15 (112/26/26/12
  sem editar ou sem progresso); o 112 zerou antes com teto 25 e contexto
  aquecido. Próxima alavanca: teto por pontos da fatia ou subfatiar arquivo
  grande por função/regra, e prova de tipos por fatia.

Leitura: arquivo por fatia é melhora real de eficiência por progresso nesta
demanda, mas não conclui sozinho nem garante tipos. Não é regra provada
para demanda acoplada (deps reais não são declaradas no fluxo) nem para
outra natureza de demanda.

## Loop até fechar (2027-01-01, pedido do Rafael)

Ajustes no Aegis (commit local `2237147`, sem push, test:fast 83/83):
arquivo único acima de 60 pontos subfatia por faixas de até 30 pontos
(sequenciais, nunca paralelas), inclusive dentro de componente de
dependências (sinalizado) e em demanda pequena com arquivo gigante;
teto de chamadas proporcional aos pontos da fatia; prova da fatia =
lint focal + typecheck sem erro novo no arquivo. Advogado do diabo achou
8 defeitos (limits legado derrubando componente, razão falsa, version,
prova inviável sem baseline, evasão por dependência) — corrigidos com
testes de fronteira 60/61, 75 sozinho, 200 com dep, limits legado.

Execução na cópia isolada pré-lint `loop-fechamento` (329 avisos/43
arquivos, Aegis instalado, robô forte glm-5.3, selo não forjado):
rodadas de fatias de 1 arquivo com lista focal injetada pelo fiscal
(linha+regra+conteúdo), subfatias sequenciais nos grandes, prova
lint+tipos por fatia e rodadas de reparo de tipos até zerar.
Resultado final: **lint 0/0, typecheck verde (app+test), suíte 678/678**.

Honestidade do caminho: o robô sozinho travou nos 4 arquivos grandes
(176 avisos restantes após rodadas) explorando sem editar; o fiscal
aplicou lote mecânico determinístico nesses arquivos (remover cast
`as any` onde o tipo real já existia, tipos reais importados) e o robô
fechou o reparo de tipos nas rodadas seguintes. Um robô apagou um teste
de propriedade para zerar lint — detectado pela suíte, restaurado com
tipos reais. Custo total do loop no log: 968 chamadas de robô,
US$1,953029 de allowance (cash US$0), tokens do ledger final parcial
6.638.927 (rodadas iniciais perdidas em reinício do sistema; custo do
log é o total conhecido). Não é economia: fechar demanda cidade custa
mais que o fechamento manual anterior (~US$0,40); o ganho provado é
fechamento com prova, não barateamento.

## Braço pré-lint atual suspenso por parâmetro (2027-01-01)

Mesma demanda 329 avisos/43 arquivos, cópia isolada `prelint-atual`, Aegis
atual local `2237147` instalado, robô forte glm-5.3, fatiamento/subfatia,
teto proporcional, prova lint+tipos por fatia, selo não forjado.

Parâmetro da primeira vez: robô inteiro 90 chamadas, 3.012.532 tokens,
US$0,271697 de allowance, zero edições; fechamento manual posterior custo
conhecido ~US$0,40, tokens Muse não medidos.

Este braço superou o parâmetro antes de fechar e foi suspenso por ordem do
Rafael, sem correção automática: ledger completo até rodada 2 = 551
chamadas, 6.111.656 tokens, US$0,938335 de allowance, cash US$0. Rodada 3
parcial interrompida por reinício + retomada parcial somam no log mais 144
chamadas e US$0,207091, tokens dessas parciais não gravados; total conhecido
695 chamadas e US$1,145426, tokens >6.111.656. Estado ao suspender: lint
0 erros/24 avisos em 2 arquivos, typecheck app verde, typecheck testes
vermelho com 9 erros, suíte final não executada. Não fechou.

## Fechamento direto sistemático com seguimento (2027-01-01, pedido do Rafael)

Ajuste no Aegis (commit local `c823767`, sem push, test:fast 83/83):
`planExecution` classifica demanda grande repetitiva com transformador
mecânico declarado como `deterministic-first` (lote sem robô, prova
barata focal com reversão contra baseline, robô só no julgamento, prova
completa uma vez no fechamento); `budgetGuard` projeta tokens por ponto
de julgamento do robô (pontos determinísticos não diluem), para em
gasto sem progresso, projeção acima do parâmetro com amostra real, ou
gasto alcançando o parâmetro com trabalho restante. Advogado do diabo
achou falso stop/continue e razões falsas (kinds não reconciliados,
dominância sem transformador, arranque frio, amostra OR, escopo
resolvido/total, inválidos) — corrigidos com testes de fronteira.

Teste na cópia isolada pré-lint `direto-sistematico` (329 avisos/43
arquivos, Aegis instalado, selo não forjado, original intocado),
parâmetro da primeira vez: 3.012.532 tokens / ~US$0,40 allowance.

- Lote determinístico ganancioso por ocorrência (candidatos
  unknown/inferir/Record/remover cast, mantido só se diagnósticos do
  arquivo continuam zero; disable/innerHTML vazio mecânicos):
  319 ocorrências de `any` tentadas, 188 mantidas, checkpoints a cada
  25. Resultado: avisos 329→134, resolvidos 195 sem nenhum token de
  robô. Prova barata durante; restaram 4 erros de tipos entre arquivos
  (a prova focal por arquivo não os viu).
- Robô só no julgamento restante (134 avisos + 4 tipos = 138 pontos),
  com seguimento por unidade e parada logo se ineficiente: primeira
  unidade (arquivo maior, 41 avisos) gastou 14 chamadas, 218.095
  tokens, US$0,038655, zero progresso — guarda parou. Segunda tentativa
  começando pelos arquivos menores: 2 unidades, 12 chamadas, 31.089
  tokens, US$0,005540, zero progresso — parada por duas unidades sem
  progresso.
- Total do robô nas duas tentativas: 26 chamadas, 249.184 tokens,
  US$0,044195 de allowance, cash US$0 — muito abaixo do parâmetro,
  porque a guarda parou cedo em vez de queimar até descobrir no fim.
- Não fechou: restam 134 avisos em 29 arquivos e 4 erros de tipos;
  suíte completa não executada (fechamento não alcançado).

Leitura honesta: replicar o fechamento direto sistematicamente
funcionou na metade mecânica (195/329 resolvidos a custo zero de robô,
prova barata durante) e o seguimento funcionou como pedido (parou logo
ao detectar ineficiência, gastando ~8% dos tokens do parâmetro). O que
não replicou foi o julgamento quente da primeira vez: robô frio por
arquivo, mesmo com lista focal, não editou nos arquivos restantes —
são justamente os `any` que exigem tipo real do contexto. Próxima
alavanca: robô com contexto aquecido entre unidades ou codemod guiado
por erro de tipo (tipo esperado da diagnóstico), não mais fatia fria.

## Braço lote-padrão (2027-01-01, correção da lentidão)

Desenho novo, em cópia isolada pré-lint (329 avisos, 43 arquivos):
agrupar ocorrências por padrão estrutural (cast, parâmetro, anotação,
genérico...), inferir o tipo pelo contexto numa passada do checker
(contextual, cadeia de uso construída, atribuição), aplicar em lote,
prova barata por lote com programas incrementais, isolar a quebra
revertendo só ocorrências atribuídas ao erro e tentar o próximo
candidato. Ocorrências sobrepostas: menor span primeiro, maior na
passada seguinte. Seguimento por rodada com parada quando a rodada
não mantém ganho.

Resultado do lote (sem robô): 195 de 317 ocorrências `any` mantidas
em 96,3s, zero tokens, zero allowance, tipos verdes. Comparação:
greedy candidato a candidato manteve 188 de 319 em cerca de 15min;
fatiamento com robô passou de 6,1M tokens sem fechar. Lint caiu de
329 para 127 avisos em 21 arquivos; suíte completa 678/678 verde
depois do lote, provando que nada quebrou.

Restante de julgamento: 127 pontos. Robô glm por arquivo, com guarda
de orçamento (parâmetro primeira vez: 3.012.532 tokens / ~US$0,40):
primeira unidade (dataMerge.test.ts, 29 pontos) gastou 18 chamadas,
318.966 tokens e US$0,059108 de allowance com zero progresso; a
guarda parou logo, como pedido. Uma unidade anterior foi interrompida
por reinício do sistema, gasto parcial desconhecido, sem edição.
Demanda não fechada neste braço; selo humano pendente, não forjado.

Leitura: a lentidão do lote foi corrigida e o lote por padrão é mais
eficiente que candidato a candidato e que fatia fria com robô. O que
ainda não fecha barato é o restante de julgamento com robô frio por
arquivo. Próxima alavanca: aquecer o robô com o que o lote aprendeu
(padrões que funcionaram e quebras típicas) ou inferência mais
profunda nos padrões restantes (Record de shards, parâmetro com
indexação, interface de teste).

Aegis: plano de execução atualizado com lote por padrão, isolamento e
parada, commit local `a8d49dc`, test:fast 83/83, sem push.

## Braço aquecido: briefing do lote antes do julgamento (2027-01-01, pedido do Rafael)

Correção pedida: limpar o que não funcionou (ganancioso lento, robô frio
por arquivo, fiscal completo por fatia) e aquecer o robô com resumo dos
padrões mantidos/quebrados do lote antes do julgamento do resto.
Aegis: `warmupBriefing` + fase de aquecimento no plano (commits locais
`a8d49dc` lote por padrão e `d62a031` aquecimento compacto, sem push,
test:fast 83/83).

Três formas testadas na cópia pré-lint (329 avisos/43 arquivos, selo
não forjado), parâmetro da primeira vez 3.012.532 tokens / ~US$0,40:

1. **Conversa contínua** (briefing + mesmo robô entre arquivos):
   lote 195 mantidas; robô resolveu 3 pontos em 6 unidades, 200.901
   tokens, US$0,027946, projeção 8,5M — parado logo. A conversa
   acumulada encareceu cada unidade (7 mil → 55 mil tokens/unidade).
2. **Compacto agrupado** (briefing + aprendido compacto, arquivos
   pequenos agrupados): lote por padrão 195 mantidas em 108,9s
   (329→127 avisos, zero token de robô); robô agrupado gastou 14
   chamadas, 355.140 tokens, US$0,067609, zero progresso — guarda parou.
3. **Compacto arquivo único + contexto injetado pelo fiscal**:
   14 chamadas, 48.462 tokens, US$0,009392, resolveu 1 ponto líquido
   (127→126; avisos 127→125 com 1 erro de tipo novo) — parado por duas
   unidades sem progresso. Suíte não executada (não fechou).

Leitura honesta: o aquecimento com padrões mantidos/quebrados, sozinho,
não replicou o julgamento quente da primeira vez. O robô edita o fácil
e trava ou quebra tipo no resto difícil, que exige tipo real do
contexto. O que funcionou de novo foi o seguimento: as três formas
pararam cedo, gastando fração do parâmetro, em vez de queimar até o
fim. Próxima alavanca continua sendo codemod guiado pelo erro de tipo
(tipo esperado do diagnóstico) ou robô com ferramentas de edição
estruturada, não mais briefing.

## Braço codemod guiado pelo erro de tipo (2027-01-01, pedido do Rafael)

Correção pedida: limpar o que não funcionou (briefing de aquecimento
saiu do Aegis: `warmupBriefing` removido) e, no restante de julgamento,
codemod guiado pelo diagnóstico: sonda que força o checker a revelar o
tipo esperado, extração desse tipo da mensagem
(`expectedTypeFromDiagnostic`), reaplicação na ocorrência atribuída,
rodadas com prova barata e guarda nova (`codemodGuard`) que para assim
que suspeita ineficiência: ganho <5% do restante, nenhum tipo esperado
novo, ou tempo acima do parâmetro. Aegis commit local `c76bc5c`, sem
push, test:fast 83/83.

Teste do zero na cópia pré-lint (329 avisos/43 arquivos conferidos por
eslint antes, selo não forjado, original intocado, zero tokens de
robô, zero allowance, zero dinheiro vivo):

- Lote por padrão: 195 mantidas, 329→127 avisos, ~100s.
- Codemod rodada 1 (sonda tudo junto): 184 diagnósticos, ganho 1/122
  (1%) — guarda parou. Cascata poluiu a atribuição.
- Correção: sonda por arquivo, atribuição só próxima (≤3 linhas),
  tipo `{}` rejeitado. Rodada: 165 diagnósticos, 36 ocorrências com
  tipo esperado, 33 tipos novos, ganho 3/122 (2%) — guarda parou.
  Defeito achado pela prova: candidato quebrado ficou com prova suja
  (erro de sintaxe); corrigido para reverter a tentativa inteira.
- Rodada final do zero: ganho 5/122 (4%) em 119,2s de codemod,
  219,2s no total — guarda parou por ganho baixo, como pedido.
  Lint final 122 avisos/20 arquivos, typecheck verde, suíte 678/678.

Leitura honesta: o diagnóstico revela tipo esperado real em parte dos
casos (ex.: `ServiceWorkerRegistration`), mas aplicar esse tipo
resolve pouco do resto difícil (5 de 122), porque o uso exige tipo
mutável, parcial ou do contexto de chamada que o diagnóstico sozinho
não entrega, e a atribuição erro→ocorrência é frágil. Comparado ao
parâmetro da primeira vez (3.012.532 tokens / ~US$0,40), o seguimento
funcionou de novo: parou cedo, gastando zero token de robô e ~3,7min.
Não fechou. Próxima alavanca não é mais briefing nem só diagnóstico:
é inferência pelo uso/chamadores (call sites, retorno, contrato) ou
robô com edição estruturada sobre lista focal já reduzida pelo lote.


## Faixa A — passe contextual e ciclo (2027-01-01)

Ciclo em `docs/ciclo-fatiamento-lint-contexto.md`, branch `cursor/ciclo-contexto`.
Medição em cópia isolada pré-lint, selo não forjado, robô não executado.

Melhor corrida (iteração 10): avisos 329→224 no lote, 215 após o checker,
136 no final. 183 `any` resolvidos, 48 `as unknown as T`. tsc app+testes
verde, suíte 678/678, 128,8s determinísticos. Projeção ponta a ponta
≈ 469s com robô a 2,5s/aviso — cabe em 840s só se essa taxa se repetir.
Parada por 10 iterações. Não zerou o lint. Tokens e custo de robô: zero.
