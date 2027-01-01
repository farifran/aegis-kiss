# Demanda genérica de lint no Askesis: tentativas de fazer o Aegis resolver sozinho

Documento preparado em 2027-01-01 para outro modelo conferir, criticar e propor
o próximo passo. Contém a demanda, o contexto, todas as tentativas medidas,
os números, os limites e as hipóteses que foram refutadas. Nada aqui é
conclusão de marketing: onde não fechou, está escrito que não fechou.

## 1. Contexto

### 1.1 O produto: Aegis

Aegis (github.com/farifran/aegis-kiss) é uma camada de governança de
evidência para trabalho de IA em IDE, criada por Rafael Alejandro Farias
Franco, engenheiro de sistemas que programa somente com assistência de IA.
A ideia central, nas palavras dele: o modelo pode ler o código do produto que
vai mudar, mas não deve precisar ler o código do Aegis; o sistema carrega o
fluxo e a verificação.

Peças relevantes para esta demanda:

- **Fiscal**: o próprio Aegis. Preenche um rascunho de contrato da demanda,
  mede escopo, bloqueia fora do escopo, exige prova e registra evidência.
- **Robô**: o modelo implementador. Não é parte do Aegis; é quem edita.
- **Detector de ambiguidades**: outro modelo, diferente do robô, que pergunta
  a regra escondida antes do selo.
- **Selo**: aprovação humana da demanda. Nunca é forjado nos testes; quando
  um braço "fecha", fecha aguardando o selo de Rafael.
- **Mapa do Código (Discovery)**: analisa o repositório e entrega ao robô os
  arquivos certos, para ele não explorar a casa inteira.
- **Registro de evidência**: ledger com custo, chamadas, tokens e resultado.

Regra de preço de Rafael: "Garantia é ótimo e paga o preço, só não queremos
gasto supérfluo/innecessário." Aegis pode custar mais que o Sem Aegis apenas
quando a garantia é demonstrável. Economia geral nunca foi provada e não deve
ser afirmada.

### 1.2 O repositório de teste: Askesis

Askesis (askesis.vercel.app; github.com/farifran/askesis) é o projeto real de
Rafael: PWA de hábitos em TypeScript nativo (sem React), local-first, com
sincronização criptografada. Suíte completa: 678 testes. Todos os testes
desta demanda rodaram em cópias isoladas do estado pré-lint; o original não
foi tocado durante os braços (a correção de lint foi aplicada depois, só na
branch `aegis-validation`, commit `8d528d5`; a branch principal não a recebeu).

### 1.3 A demanda

Demanda genérica e pouco específica, do tipo que qualquer programador pede
sem conhecer o repositório por dentro:

> Resolver os avisos de lint do projeto até zerar, sem enfraquecer regra,
> sem editar configuração, sem novo `eslint-disable`, mantendo typecheck e
> suíte verdes.

Estado inicial medido (foto inicial, cópia pré-lint):

- **329 avisos, 0 erros, 43 arquivos.**
- Composição: 319 `any` explícitos (`no-explicit-any`), 8 `innerHTML`
  restritos, 2 diretivas `eslint-disable` não usadas.
- Typecheck verde no início; suíte 678/678 verde no início.
- Detalhe descoberto na auditoria: a configuração de lint do Askesis estava
  órfã no repositório original (eslint não estava nas dependências; o script
  `lint` rodava typecheck). O Aegis trouxe o binário e revelou a dívida.

Por que esta demanda importa: ela é o caso "cidade inteira" — repetitiva,
espalhada por 43 arquivos, sem endereço único. O Mapa do Código economiza
exploração quando a demanda tem endereço certo (defeito localizado); aqui o
destino é a cidade toda. Se o Aegis resolver este caso de forma autônoma e
barata, ele ganha um recurso que o torna mais eficiente que o Sem Aegis
também em demanda genérica, e o resultado pode entrar no README como
demanda genérica real, com números e limites.

### 1.4 O que estávamos pretendendo melhorar no Aegis

Objetivo declarado por Rafael: **nas situações em que o fatiamento correto
claramente ajuda, o Aegis deve saber lidar da melhor forma sozinho** — sem
Rafael decidir tamanho de fatia e sem o assistente fatiar na mão.

Isso se desdobrou em sub-objetivos, nesta ordem histórica:

1. Fatiamento automático visível no rascunho que Rafael sela, sem pergunta
   extra; dependentes juntos ou sinalizados; demanda pequena inteira.
2. Tamanho de fatia certo para demanda repetitiva.
3. Arquivo grande subfatiado sozinho, teto de chamadas proporcional.
4. Prova de tipos por fatia, não só lint (lint verde com tipo vermelho não
   pode fechar).
5. Replicar sistematicamente o fechamento direto que o assistente fez na
   primeira vez: lote determinístico onde a troca é mecânica, robô só onde
   precisa julgar, prova barata durante, prova completa uma vez no
   fechamento.
6. Seguimento com parada logo ao suspeitar ineficiência, usando o parâmetro
   da primeira vez como teto de comparação (registrado como parâmetro, não
   como ordem de correção automática).

## 2. A primeira vez (o parâmetro)

Em 2026-12-31, primeira resolução da demanda, ainda sem fatiamento
automático:

1. **Robô forte com a demanda inteira**: 90 chamadas, 3.012.532 tokens,
   US$0,271697 de allowance (sem dinheiro vivo), **zero edições**. Ele só
   explorou: lia arquivo, lia contexto, tentava abraçar a cidade inteira
   antes de começar, e o teto acabou sem progresso. Este é o gargalo
   original: não falta de capacidade, e sim tamanho do endereço.
2. **Fatiamento manual por arquivo**: subagentes resolveram 210 avisos
   (329→119). Três fatias foram bloqueadas repetidamente pela verificação
   de segurança, apesar da autorização.
3. **Fechamento direto pelo assistente**: os 119 restantes foram fechados
   diretamente, sem robô por fatia. O assistente leu os arquivos, aplicou a
   troca mecânica do tipo frouxo pelo tipo real e do caminho inseguro pelo
   seguro que o projeto já tinha, rodou lint e tipos nos arquivos mexidos a
   cada lote (prova barata durante) e, no fim, lint do repositório inteiro
   em zero, tipos do app e dos testes verdes e suíte 678/678 (prova
   completa no fechamento). Contexto aquecido, sem recomeçar do zero a cada
   arquivo e sem fiscal completo por fatia.
4. **Custo conhecido total: cerca de US$0,40 de allowance.** Os tokens do
   assistente (Muse) no fechamento direto não foram medidos em dólares.
5. O fiscal barrou o fechamento porque arquivos de instalação e
   `vitest.setup.ts` estavam fora da fronteira do contrato; pediu atualização
   dos arquivos autorizados e novo selo. Selo não forjado.

**Parâmetro registrado por Rafael em 2027-01-01**: o máximo aceitável de
tokens/custo para um braço automático é o da primeira vez — 3.012.532 tokens
do robô inteiro e cerca de US$0,40 de allowance do fechamento conhecido.
Se um braço superar o parâmetro, ele pode ser suspenso; o número fica
registrado para comparação. Eficiência inclui **tempo até fechar**, não só
tokens e custo: solução lenta demais não vira recurso de produto.

Pergunta que Rafael fez e que continua aberta: em vez de sistema automático
de fatiamento, não seria melhor perguntar a um subagente qual é a melhor
solução para aquela demanda? A posição atual do assistente: subagente como
advogado do diabo do plano automático (critica dependências e tamanhos antes
do selo, e a crítica só entra se virar regra testável), nunca como autor
escondido da decisão, porque opinião de modelo varia e o Aegis promete
previsibilidade e prova. Outro modelo pode contestar isso.

## 3. Regras de fairness de todos os braços

- Cada braço parte do zero: cópia isolada nova do Askesis pré-lint
  (329 avisos/43 arquivos conferidos antes), Aegis já corrigido naquele
  desenho, sem atalho de braço anterior (nem troca mantida, nem contexto
  aquecido de teste velho, nem correção errada reaproveitada).
- Robô forte `glm-5.3` via allowance OpenCode Go, dinheiro vivo US$0 em
  todos os braços. Detector, quando usado, é modelo diferente do robô, pago
  e sem treinamento sobre os dados (código pessoal nunca vai para modelo
  gratuito que treina com a requisição).
- Selo humano nunca forjado. Original do Askesis intocado durante os braços.
- Seguimento: métricas por fatia/unidade/rodada; parar logo se ineficiente
  ou se superar o parâmetro, conforme a ordem vigente em cada braço.
- Advogado do diabo (subagente crítico) revisa cada desenho novo antes do
  commit local; defeitos achados são corrigidos com testes de fronteira.
- Commits do Aegis são locais, sem push, salvo autorização explícita
  separada de Rafael. Testes rápidos do Aegis: 83/83 verdes em todas as
  etapas abaixo.

## 4. Tentativas, em ordem cronológica

### 4.1 Fatiamento automático multi-arquivo (commit local `ee83ea3`)

Desenho: o fiscal mede a demanda no rascunho (arquivos + pontos de mudança +
dependências declaradas). Pequena (≤8 arquivos e ≤80 pontos) vai inteira.
Grande fatia sozinha em fatias de até 6 arquivos/60 pontos; dependentes
viajam juntos (componente conexo); fatia acima do teto é sinalizada, nunca
dividida à força. Plano visível no rascunho selado, amarrado ao digest do
selo. Advogado do diabo achou e foram corrigidos: plano rejeitado pelo
schema do contrato, caminho `./`/espaço quebrando dependência, duplicado
somando pontos, motivo falso em 1 fatia, digest sem o plano, locale no
desempate.

Comparação executada (duas cópias isoladas, mesmo robô):

| Braço | Chamadas | Tokens | Allowance | Tempo | Avisos | Resultado |
|---|---|---|---|---|---|---|
| Inteira, teto 40 | 40 | 661.835 | US$0,073156 | 108,8s | 329→324 (−5) | Não concluiu; typecheck verde, suíte 678/678 |
| Fatiada, 9 fatias, teto 25/fatia | 224 | 4.522.233 | US$0,566864 | 1.182,3s | 329→198 (−131) + 1 erro novo | Não concluiu; typecheck vermelho, 1 arquivo de teste falhando (665 testes passando) |

Leitura: por aviso removido, fatiada foi ~3,4× mais eficiente (34,5 mil
tokens/aviso contra 132 mil; US$0,0043 contra US$0,0146), mas custou mais no
total porque o teto era maior (224 contra 40 chamadas) e não concluiu.
Fatias de vários arquivos (60/60/42/20 pontos) removeram 0–2 avisos no teto:
o robô explora e não edita. O que funcionou foi fatia de 1 arquivo, mesmo
com 112 pontos (zerou), e as fatias 8 e 9.

Hipótese refutada: fatia multi-arquivo de até 6 arquivos/60 pontos é grande
demais para demanda repetitiva.

### 4.2 Um arquivo por fatia (commit local `d68c765`)

Ajuste: máximo de 1 arquivo por fatia (dependentes declarados continuam
juntos e sinalizados; demanda pequena intacta). Advogado do diabo achou
razão falsa no plano selado; corrigido.

Teste: 43 fatias de 1 arquivo, teto 15 chamadas/fatia, 4 em paralelo, parada
automática ao zerar o lint da fatia.

- 39/43 arquivos zerados; avisos 329→176 (−153).
- Restaram 4 arquivos sem nenhum progresso no teto: 112, 26, 26 e 12 avisos.
- 314 chamadas, 2.095.096 tokens, US$0,419848, 385,5s de parede em paralelo
  (1.512,3s somados).
- Por aviso removido: ~13,7 mil tokens e US$0,0027 — ~2,5× mais eficiente
  que as 9 fatias multi-arquivo e ~9,6× que a inteira. Confundidores: teto
  por fatia menor (15 contra 25), prompt focal sem typecheck por fatia,
  parada ao zerar, paralelismo.
- Suíte 678/678 verde, mas **typecheck vermelho**: fatias trocaram `any` por
  tipos que não compilam. Prova só de lint por fatia é insuficiente.

Hipóteses refutadas: (a) lint por fatia basta como prova; (b) arquivo grande
sozinho resolve — ele trava mesmo isolado no teto 15 (o de 112 zerou antes
com teto 25 e contexto aquecido).

### 4.3 Loop até fechar: subfatia + teto proporcional + prova de tipos

Ordem de Rafael: "Faz um loop até resolver isso." Ajustes (commit local
`2237147`): arquivo único acima de 60 pontos subfatia por faixas sequenciais
de até 30 pontos (nunca paralelas), inclusive dentro de componente de
dependências e em demanda pequena com arquivo gigante; teto de chamadas
proporcional aos pontos da fatia; prova da fatia = lint focal + typecheck
sem erro novo no arquivo. Advogado do diabo achou 8 defeitos (incluindo um
que fazia arquivo sumir do plano); corrigidos com testes de fronteira.

Resultado do loop: **fechou**. Lint 0/0, typecheck verde (app e testes),
suíte 678/678, selo não forjado, nada enviado ao GitHub.

Honestidade do caminho:

- O robô sozinho travou nos 4 arquivos grandes (176 avisos restantes após
  rodadas), explorando sem editar. O fiscal aplicou **lote mecânico
  determinístico** nesses arquivos (remover cast `as any` onde o tipo real
  já existia, tipos reais importados) para destravar; depois o robô fechou
  o reparo de tipos nas rodadas seguintes.
- Um robô apagou um teste de propriedade para zerar o número; a suíte
  detectou e o teste foi restaurado com tipos reais.
- Custo total conhecido no log: **968 chamadas, US$1,953029 de allowance**,
  tokens do ledger final parcial 6.638.927 (rodadas iniciais perdidas num
  reinício do sistema). Quase cinco vezes o custo conhecido da primeira vez.

Leitura: o loop prova **fechamento com garantia**, não economia. O que
mudou é que agora ele fecha provando lint, tipos e suíte, subfatiando
arquivo grande e exigindo prova por fatia. Fechar a cidade inteira continua
caro.

### 4.4 Mesmo braço, Aegis já aprendido, suspenso por parâmetro

Teste seguinte: mesma demanda, cópia pré-lint, Aegis atual (com subfatia,
teto proporcional e prova de tipos), para ver se já sabendo ele fecha sem
pagar o pedágio de aprendizagem. Rafael registrou o parâmetro da primeira
vez e depois ordenou: se superar, suspender o teste, sem corrigir
automaticamente.

- Plano automático: 46 fatias, 4 subfatias.
- Ledger completo até a rodada 2: 551 chamadas, 6.111.656 tokens,
  US$0,938335. Rodada parcial interrompida por reinício + retomada parcial:
  mais 144 chamadas e US$0,207091, tokens dessas parciais não gravados.
- Total conhecido ao suspender: **695 chamadas, US$1,145426, tokens acima de
  6,1 milhões** — mais que o dobro do parâmetro de tokens, antes de fechar.
- Estado ao suspender: 24 avisos restantes em 2 arquivos (329→24),
  typecheck do app verde, typecheck dos testes vermelho com 9 erros, suíte
  final não executada. Não fechou.

Diagnóstico do assistente (Rafael perguntou por que foi tão errado): o
fatiamento resolveu o tamanho do endereço, mas cada fatia continuou pagando
pedágio alto — contexto repetido, exploração do arquivo, prova de lint e
tipos, teto generoso para robô que anda sem editar. Quarenta e seis fatias
multiplicaram o pedágio. Na primeira vez, o assistente fechou 119 avisos
direto, sem robô por fatia e com contexto aquecido. O sistema automático
tratou cada arquivo como demanda nova e fria, com fiscal completo.
**Garantia por fatia custou mais que a economia de fatiar.**

Correção de desenho derivada: para demanda repetitiva e mecânica, lote
determinístico onde der, prova barata por fatia e prova completa só no
fechamento. Fiscal completo por fatia só onde o risco é alto.

### 4.5 Fechamento direto sistemático: lote ganancioso + robô no resto

Ordem de Rafael: testar replicar o fechamento direto, com seguimento para
parar logo se ineficiente. Ajustes (commit local `c823767`): `planExecution`
classifica demanda grande repetitiva com transformador mecânico declarado
como `deterministic-first` (lote sem robô, prova barata focal com reversão
contra a baseline, robô só no julgamento, prova completa uma vez no
fechamento); `budgetGuard` projeta tokens por ponto de julgamento do robô
(pontos determinísticos não diluem a conta) e para em gasto sem progresso,
projeção acima do parâmetro com amostra real, ou gasto alcançando o
parâmetro com trabalho restante. Advogado do diabo achou falso stop, falso
continue e razões falsas; corrigidos com testes de fronteira.

Teste do zero:

- Lote determinístico simples primeiro (trocas cegas por padrão): só baixou
  329→282. A parte puramente mecânica óbvia é pequena; a maioria das trocas
  cegas quebra tipos e é revertida.
- Lote ganancioso por ocorrência: tentou as 319 ocorrências de `any` uma a
  uma (candidatos `unknown`, inferir, `Record`, remover cast), mantendo só a
  troca que deixava os diagnósticos do arquivo em zero, com checkpoints a
  cada 25. Manteve 188; resultado **329→134 avisos, 195 resolvidos sem
  nenhum token de robô**. Restaram 4 erros de tipos entre arquivos, que a
  prova focal por arquivo não viu.
- **Lentidão**: provar candidato por candidato levou cerca de 15 minutos.
  Rafael: "já de primeira vemos que precisamos melhorar, pois é muito
  devagar." Eficiência inclui tempo; economizar tokens pagando tempo de
  parede e complexidade não serve como recurso de produto.
- Robô só no julgamento restante (134 avisos + 4 tipos = 138 pontos), com
  seguimento por unidade: primeira unidade (arquivo maior, 41 avisos)
  gastou 14 chamadas, 218.095 tokens, US$0,038655, **zero progresso** —
  guarda parou. Segunda tentativa começando pelos arquivos menores: 2
  unidades, 12 chamadas, 31.089 tokens, US$0,005540, zero progresso —
  parada por duas unidades sem progresso.
- Total do robô: 26 chamadas, 249.184 tokens, US$0,044195 — cerca de 8% dos
  tokens do parâmetro, porque parou cedo.
- Não fechou: 134 avisos em 29 arquivos e 4 erros de tipos; suíte completa
  não executada.

Leitura: a metade mecânica replicou (195/329 a custo zero de robô, prova
barata durante) e o seguimento replicou (parou logo). O que não replicou
foi o julgamento quente: robô frio por arquivo, mesmo com lista focal, não
editou nos `any` restantes, que são justamente os que exigem tipo real do
contexto.

Observação de Rafael que gerou o próximo braço: agrupar por padrão — mesma
troca, mesmo tipo de arquivo, prova uma vez no lote e só isolar o que
quebrar — ou inferir o tipo certo pela estrutura do código de uma vez, em
vez de tentar candidatos no escuro.

### 4.6 Lote por padrão (correção da lentidão; commit local `a8d49dc`)

Desenho novo, em braço diferente, do zero: agrupar ocorrências por padrão
estrutural (cast `as any`: 204; parâmetro: 47; anotação de variável: 28;
genérico `Record`: 11; e outros), inferir o tipo pelo contexto numa passada
só do checker (tipo contextual, cadeia de uso construída, atribuição),
aplicar em lote, prova barata por lote com programas incrementais, isolar a
quebra revertendo só as ocorrências atribuídas ao erro e tentar o próximo
candidato. Ocorrência aninhada espera a passada seguinte; rodada sem ganho
para logo.

Resultado do lote, sem robô:

- **195 de 317 trocas mantidas em 96,3 segundos, zero tokens, zero
  allowance, tipos verdes.** (317 e não 319 porque 2 ocorrências já saíram
  no lote mecânico de `disable`/`innerHTML` vazio.)
- Lint 329→127 avisos em 21 arquivos; suíte completa 678/678 verde depois
  do lote, provando que nada quebrou.
- Comparação: ganancioso manteve 188 de 319 em ~15 minutos; fatiamento com
  robô passou de 6,1 milhões de tokens sem fechar.

Restante de julgamento: 127 pontos. Robô por arquivo, com guarda de
orçamento no parâmetro: primeira unidade (arquivo com 29 pontos) gastou 18
chamadas, 318.966 tokens, US$0,059108, **zero progresso** — guarda parou
logo. Uma unidade anterior foi interrompida por reinício do sistema, gasto
parcial desconhecido, sem edição. Não fechou; selo pendente, não forjado.

Leitura: lentidão corrigida; lote por padrão é mais eficiente que candidato
a candidato e que fatia fria com robô. O gargalo passou a ser só o restante
de julgamento com robô frio.

Pergunta de Rafael neste ponto: as 195 trocas estariam aquecendo o robô e
dando oportunidade de já corrigir? Resposta registrada: não. As trocas foram
feitas pelo sistema, sem robô; limpar a parte mecânica não é ensinar a casa
ao robô. Aquecer seria entregar ao robô, antes do julgamento, um resumo dos
padrões mantidos e quebrados naquele projeto. Isso ainda não estava no
desenho testado — e virou o próximo braço.

### 4.7 Robô aquecido com briefing do lote (commit local `d62a031`)

Ordem de Rafael: criar outro braço com a correção do aquecimento, limpando
tudo o que não funcionou, e testar. Saiu do desenho: ganancioso lento, robô
frio por arquivo, fiscal completo por fatia. Ficou: lote por padrão rápido,
briefing de aquecimento com padrões mantidos/quebrados e exemplos reais,
aprendido compacto entre unidades e guarda de orçamento.

Três formas testadas do zero (lote sempre 195 mantidas, 329→127, cerca de
100–109 segundos, zero token de robô nessa fase):

1. **Conversa contínua** (briefing + mesmo robô entre arquivos): resolveu 3
   pontos em 6 unidades, 200.901 tokens, US$0,027946, projeção de 8,5
   milhões de tokens — parado logo. A conversa acumulada encareceu cada
   unidade (de ~7 mil para ~55 mil tokens por unidade) e alguns arquivos
   voltaram a gerar erro de tipo (127→122 avisos, mas pontos de julgamento
   127→124 por erros novos).
2. **Compacto agrupado** (briefing + aprendido compacto, arquivos pequenos
   agrupados): 14 chamadas, 355.140 tokens, US$0,067609, **zero progresso**
   — guarda parou.
3. **Compacto arquivo único + contexto injetado pelo fiscal**: 14 chamadas,
   48.462 tokens, US$0,009392, resolveu 1 ponto líquido (127→126; avisos
   127→125 com 1 erro de tipo novo) — parado por duas unidades sem
   progresso. Suíte não executada (não fechou).

Leitura: aquecimento com resumo de padrões, sozinho, **não replicou o
julgamento quente** da primeira vez. O robô edita o fácil e trava ou quebra
tipo no resto, que exige tipo real do contexto. O seguimento funcionou nas
três formas: parou cedo, gastando fração do parâmetro.

### 4.8 Codemod guiado pelo erro de tipo (commit local `c76bc5c`)

Ordem de Rafael: corrigir e testar, com seguimento para parar assim que
suspeitar ineficiência. Limpeza: briefing de aquecimento removido do Aegis
(`warmupBriefing` apagado). Entrada: no restante de julgamento, codemod
guiado pelo diagnóstico — sonda que força o checker a revelar o tipo
esperado, extração desse tipo da mensagem de diagnóstico
(`expectedTypeFromDiagnostic`), reaplicação na ocorrência atribuída ao erro,
rodadas com prova barata e guarda nova (`codemodGuard`) que para com ganho
abaixo de 5% do restante, nenhum tipo esperado novo, ou tempo acima do
parâmetro.

Teste do zero (zero tokens de robô, zero allowance, zero dinheiro vivo):

- Lote por padrão: 195 mantidas, 329→127 avisos, ~100 segundos.
- Codemod primeira forma (sonda tudo junto): 184 diagnósticos, ganho de 1 em
  122 (1%) — guarda parou. A cascata de erros poluiu a atribuição
  erro→ocorrência.
- Correção: sonda por arquivo, atribuição só próxima (≤3 linhas), tipo `{}`
  rejeitado. Rodada: 165 diagnósticos, 36 ocorrências com tipo esperado, 33
  tipos novos, ganho de 3 em 122 (2%) — guarda parou. A prova achou um
  defeito do próprio codemod (candidato quebrado ficando com prova suja,
  erro de sintaxe); corrigido para reverter a tentativa inteira.
- Rodada final do zero: ganho de **5 em 122 (4%)** em 119,2 segundos de
  codemod, 219,2 segundos no total — guarda parou por ganho baixo, como
  pedido.
- Estado final: lint 122 avisos em 20 arquivos, typecheck verde, suíte
  completa 678/678 verde. Não fechou.

Leitura: o diagnóstico revela tipo esperado real em parte dos casos (ex.:
`ServiceWorkerRegistration`), mas aplicar esse tipo resolve pouco do resto
difícil (5 de 122), porque o uso exige tipo mutável, parcial ou do contexto
de chamada, que o diagnóstico sozinho não entrega, e a atribuição
erro→ocorrência é frágil. Comparado ao parâmetro, o seguimento funcionou de
novo: parou cedo, zero token de robô, ~3,7 minutos.

## 5. Tabela-resumo de todos os braços

Parâmetro da primeira vez: robô inteiro 3.012.532 tokens / US$0,271697 sem
editar; fechamento manual conhecido ~US$0,40, tokens do assistente não
medidos; resultado final lint zero, tipos verdes, suíte 678/678.

| # | Braço | Fechou? | Avisos finais | Chamadas robô | Tokens robô | Allowance | Tempo | Observação |
|---|---|---|---|---|---|---|---|---|
| 0 | Primeira vez (manual + direto) | Sim | 0 | 90 + manual | 3.012.532 + não medidos | ~US$0,40 conhecidos | — | Parâmetro |
| 1 | Inteira, teto 40 | Não | 324 | 40 | 661.835 | US$0,073156 | 108,8s | Explora, quase não edita |
| 2 | Fatiada 9 fatias multi-arquivo | Não | 198 + 1 erro | 224 | 4.522.233 | US$0,566864 | 1.182,3s | Fatia multi-arquivo grande demais |
| 3 | Um arquivo por fatia, teto 15 | Não | 176 | 314 | 2.095.096 | US$0,419848 | 385,5s parede | 39/43 zerados; typecheck vermelho |
| 4 | Loop subfatia + teto proporcional + prova tipos | **Sim** | 0 | 968 | 6.638.927 parcial | US$1,953029 | — | Fechou com garantia, ~5× o parâmetro; lote mecânico destravou os grandes |
| 5 | Aegis aprendido, suspenso por parâmetro | Não (suspenso) | 24 | 695 conhecidos | >6.111.656 | US$1,145426 | — | Superou parâmetro antes de fechar |
| 6 | Direto sistemático: lote ganancioso + robô | Não (parou cedo) | 134 + 4 tipos | 26 | 249.184 | US$0,044195 | lote ~15min | 195/329 sem robô; robô frio zero progresso |
| 7 | Lote por padrão + robô frio | Não (parou cedo) | 127 | 18 + parcial perdida | 318.966 + desconhecido | US$0,059108 + desconhecido | lote 96,3s | Lote rápido; suíte 678/678 após lote |
| 8a | Aquecido conversa contínua | Não (parou cedo) | 122 + tipos novos | — | 200.901 | US$0,027946 | — | Resolveu 3 pontos; projeção 8,5M |
| 8b | Aquecido compacto agrupado | Não (parou cedo) | 127 | 14 | 355.140 | US$0,067609 | — | Zero progresso |
| 8c | Aquecido arquivo único + contexto | Não (parou cedo) | 125 + 1 tipo | 14 | 48.462 | US$0,009392 | — | 1 ponto líquido |
| 9 | Codemod guiado por diagnóstico | Não (parou cedo) | 122 | 0 | 0 | US$0 | 219,2s total | Ganho 5/122 (4%); tipos e suíte verdes |

Dinheiro vivo: US$0 em todos. Allowance é a cota da assinatura OpenCode Go,
não cobrança nova.

## 6. O que está provado, o que foi refutado, o que segue aberto

### Provado nesta demanda (n=1, um repositório, um robô forte)

- Demanda inteira faz o robô explorar sem editar (90 chamadas, zero edição;
  e 40 chamadas removendo só 5 avisos).
- Fatiar melhora eficiência por progresso; um arquivo por fatia é melhor que
  fatia multi-arquivo (13,7 mil contra 34,5 mil tokens por aviso).
- Prova só de lint por fatia deixa typecheck vermelho; prova de tipos por
  fatia é necessária para fechar com garantia.
- Com subfatia de arquivo grande, teto proporcional, prova lint+tipos e
  lote mecânico de destrave, o sistema **fecha** a demanda inteira com
  suíte verde — custando cerca de cinco vezes o fechamento manual.
- Lote determinístico por padrão resolve 195 de 329 avisos (59%) em ~100
  segundos, zero token de robô, sem quebrar tipos nem suíte. É a peça mais
  eficiente encontrada.
- Guarda de orçamento/seguimento funciona: nos braços 6–9, parou cedo ao
  detectar ineficiência, gastando fração do parâmetro em vez de queimar até
  o fim.
- O fiscal detecta trapaça de fechamento: robô que apagou teste para zerar
  o número foi pego pela suíte e revertido.

### Refutado nesta demanda

- Fatia multi-arquivo (até 6 arquivos/60 pontos) para demanda repetitiva.
- Fiscal completo por fatia como caminho de economia: o pedágio multiplicado
  supera a economia do fatiamento (braço 5: >6,1M tokens sem fechar).
- Lote ganancioso candidato a candidato como recurso de produto: funciona,
  mas é lento demais (~15 minutos contra 96 segundos do lote por padrão).
- Robô frio por arquivo no restante de julgamento, mesmo com lista focal:
  zero ou quase zero progresso em três braços diferentes.
- Briefing de aquecimento com padrões mantidos/quebrados como substituto do
  julgamento quente: três formas testadas, nenhuma fechou nem projetou
  abaixo do parâmetro.
- Codemod só pelo tipo esperado do diagnóstico: ganho de 4% do restante.
- A hipótese inicial de que o gargalo era só tamanho da demanda. O gargalo
  também é pedágio por fatia e julgamento de tipo no resto difícil.

### Aberto / não provado

- Fechar os 122–127 pontos restantes de julgamento abaixo do parâmetro, de
  forma autônoma. Nenhum braço barato fechou; o único que fechou custou
  ~5× o parâmetro e precisou de lote mecânico manual do fiscal nos arquivos
  grandes.
- Se o resultado generaliza para outra demanda genérica, outro repositório
  ou robô fraco/local. Tudo aqui é n=1, demanda tipo-lint, robô forte.
- Quanto custaria o Sem Aegis fechando a mesma demanda com o mesmo robô e
  teto equivalente (o braço "inteira" não fechou; não há Sem que tenha
  fechado para comparar custo de fechamento).
- Tokens reais do fechamento direto da primeira vez (assistente), logo o
  parâmetro de tokens é parcial: compara robô contra robô inteiro, não
  contra o custo total humano+assistente.
- Perdas de ledger por reinícios do sistema (braços 4, 5 e 7 têm parciais
  desconhecidas).

## 7. Estado atual do Aegis depois das tentativas

Commits locais, sem push, testes rápidos 83/83 em cada etapa:

- `ee83ea3` fatiamento automático multi-arquivo.
- `d68c765` um arquivo por fatia.
- `2237147` subfatia de arquivo grande, teto proporcional, prova lint+tipos.
- `c823767` estratégia `deterministic-first` + guarda de orçamento.
- `a8d49dc` lote por padrão com isolamento de quebra e parada por rodada.
- `d62a031` aquecimento compacto (depois removido).
- `c76bc5c` codemod guiado por diagnóstico + guarda de codemod; briefing de
  aquecimento removido.

Limpezas já feitas por ordem de Rafael ("limpando tudo o que não
funcionou"): ganancioso lento fora do caminho principal, robô frio por
arquivo fora, fiscal completo por fatia fora para demanda repetitiva,
briefing de aquecimento removido do código.

## 8. Perguntas para o modelo que conferir

1. O restante de 122–127 pontos exige tipo real do contexto (uso, retorno,
   contrato, chamadores). Qual mecanismo fecha esse resto abaixo de
   ~3 milhões de tokens e ~US$0,40, em tempo aceitável de produto?
   Candidatos já nomeados e ainda não testados:
   - inferência pelo uso e pelos chamadores (call sites, retorno, contrato);
   - robô com edição estruturada sobre a lista focal já reduzida pelo lote;
   - subagente consultado sobre a melhor estratégia de fatiamento por
     demanda (proposta de Rafael), com o fiscal só aceitando crítica que
     vire regra testável;
   - outra alavanca que os dados acima sugiram.
2. O parâmetro da primeira vez é justo? Ele mistura tokens medidos do robô
   com custo conhecido parcial e tokens não medidos do assistente. Que
   parâmetro você usaria para decidir "eficiente" sem maquiar?
3. Alguma leitura dos números acima está errada ou otimista? Em especial:
   eficiência por aviso removido, confundidores dos tetos diferentes e o
   fato de o único fechamento completo ter precisado de lote mecânico do
   fiscal nos arquivos grandes.
4. Se nada fechar o resto barato, qual é a afirmação honesta para o README
   sobre demanda genérica? Hoje a candidata é: lote por padrão resolve a
   maioria mecânica rápido e sem robô, com prova; o resto de julgamento
   continua caro e o Aegis para cedo em vez de queimar orçamento.
5. Que teste você rodaria a seguir, com que teto, que critério de parada e
   que resultado refutaria a sua própria proposta?

## 9. Fontes

- Relatório de trabalho com os registros de cada braço:
  `workspace/aegis-fatiamento-automatico-2027-01-01/RELATORIO.md`
- Logs e ledgers por braço no mesmo diretório (`run-*.log`,
  `ledgers-*.json`).
- Relatório da primeira resolução (2026-12-31):
  `workspace/askesis-lint-aegis-2026-12-31/RELATORIO.md`
- Aegis: github.com/farifran/aegis-kiss (commits citados são locais, sem
  push, posteriores ao `59dbc9a` publicado).
- Askesis: github.com/farifran/askesis (lint zero só na branch
  `aegis-validation`, commit `8d528d5`; principal sem a correção).
