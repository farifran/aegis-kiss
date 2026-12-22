# Contrato de risco alto: orientação adversarial e mutation (docs, sem ferramenta nova)

Para risco alto, escreva cada `AC-*` tentando quebrá-lo antes de implementar.
Isto é orientação de escrita, não um gate mecânico nem mutation testing executado.

## Adversarial por cenário

- **Fronteiras do domínio:** número (NaN, ±Infinity, zero, negativo, limite
  exato e um passo além), texto/coleção (vazio, nulo, só espaços, muito longo),
  tempo (virada de dia/mês, fuso), dinheiro (centavos, arredondamento).
- **Estado:** repetir a operação (idempotência), ordem invertida, concorrência,
  falha no meio (rede/disco) e recuperação, dado legado/corrompido.
- **Autoridade:** quem não deveria conseguir (sem permissão, outro dono,
  entrada forjada) e o que acontece quando tenta.
- **Negação explícita:** o que o sistema **não** deve fazer (não apagar, não
  enviar, não vazar) vira cenário próprio, não comentário.

## Mutation como pergunta, não como suíte

Para cada teste de `AC-*`, pergunte: *se eu inverter esta condição, trocar
`<` por `<=`, remover esta linha ou retornar constante, algum teste falha?*
Se não, o teste é raso: fortaleça a asserção no ramo real do `Dado:` até a
mutação imaginada quebrar o teste. Não é preciso rodar mutation testing;
a pergunta já elimina tautologia e cobertura decorativa.

## Revisão

Risco alto exige reviewer independente (identidade + digest no
`record-review`). Sem subagente de IDE, use o adaptador opcional
`tools/external-reviewer.mjs` (OpenAI-compatível/Ollama, fora do core e do pacote npm; exemplo no repositório) e
registre só identidade e digest — nunca a saída bruta nem chaves.
