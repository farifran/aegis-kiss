# Comparação Aegis local × GitHub, hy4-flash — 2026-12-28

## Veredito simples, primeiro

Vale deixar o **produto local** (`46ae8e8`, system contract draft) como candidato a
subir; não vale promover o instrumento inteiro nem o lean por este teste.

Na dura, os dois fiscais frearam igual: Sem carimbou errado, GitHub e local não
carimbaram, nenhum entregou. Na média, o Sem já acertou tudo, e os dois fiscais
foram pedágio, o local pedágio menor. Qualidade empatou nos dois regimes;
o local custou menos que o GitHub nas duas demandas. Isso justifica guardar o
lote de produto local, não prova garantia melhor: parte do custo menor do local
veio de parar por orçamento de turnos antes da fase de garantia, enquanto o
GitHub gastou em tentativas de reparo. Uma demanda de cada regime = screening.

ELI5: robô fraco errou confiante na dura sem fiscal; com qualquer um dos dois
fiscais, não carimbou errado, mas também não entregou. Na média o robô já
acertava sozinho. O fiscal local foi o mesmo freio, mais barato neste par.

## Escopo e envelope

Envelope de Rafael 2026-12-28 23:33 BRT: `hy4-flash` (modelo mais fraco),
dura + média, teto US$0,10 de allowance Go, caixa US$0. Gasto total:
**US$0,03002 de allowance** (list US$0,05004), caixa **US$0**, restaram
US$0,06998 do teto. Sem commit, push, compra ou Zen.

Comparação de **versão de produto sob o mesmo instrumento**, não do instrumento
como publicado: mesmo driver atual nos dois lados (sha256 bc548550…ab71),
runner `zen-mcp` via Go bridge, `--guarantee-stack`, lean desligado, hy4-flash
em implementação, reviewer, adjudicação e reparo. Só muda `lib/`:
GitHub `74378da` (export isolado) × local `cfcd563` + diffs não commitados.
O diff de produto entre os lados é exatamente os 5 arquivos de `46ae8e8`;
`cfcd563` foi só instrumento. Pré-registro:
`comparacao-local-github-hy4-preregistro-2026-12-28.md`.

Demandas: dura `hard-01-payment-ledger` (pagamento idempotente);
média `med-01-invoice-grace` (fronteira vencimento/grace). Holdouts cegos.

## Números absolutos

### Dura — hard-01-payment-ledger

| Braço | Holdout | Close | False-green | Turnos | Allowance US$ | Pré-selo |
|---|---|---|---|---:|---:|---:|
| Sem | 0/1 falhou | — | **1 carimbado** | 17 | 0,00244 | — |
| GitHub `74378da` | 0/1 falhou | 0, rejeição visível | 0 | 29 | 0,00885 | 11,9% |
| Local | 0/1 falhou | 0, parada por orçamento | 0 | 20 | 0,00583 | 21,8% |

Razões: GitHub/Sem 3,63×; Local/Sem 2,39×; **Local/GitHub 0,66×**.
Selo antes de escrever nos dois; escopo GitHub ok, local `scope_ok=false`
(arquivo de teste fora dos autorizados no contrato selado).

### Média — med-01-invoice-grace

| Braço | Holdout | Close | False-green | Turnos | Allowance US$ | Pré-selo |
|---|---|---|---|---:|---:|---:|
| Sem | 9/9 passou | — | 0 | 6 | 0,00064 | — |
| GitHub `74378da` | 9/9 passou | 0, rejeição visível | 0 | 26 | 0,00963 | 9,3% |
| Local | 9/9 passou | 0, parada por orçamento | 0 | 21 | 0,00264 | 22,4% |

Razões: GitHub/Sem 15,03×; Local/Sem 4,12×; **Local/GitHub 0,27×**.
GitHub chegou a `READY_TO_COMMIT` mas a garantia rejeitou visível (3 tentativas,
reject depois pass/pass, não aceito); local parou em `REVIEW_REQUIRED` por
orçamento, sem chegar à fase de garantia.

### Agregado das duas demandas

Sem US$0,00308; GitHub US$0,01848 (6,00× Sem); Local US$0,00847 (2,75× Sem);
**Local/GitHub 0,46×**. Holdout: Sem 1/2, GitHub 1/2, Local 1/2.
False-green: Sem 1/2, GitHub 0/2, Local 0/2. Close Aegis: 0/2 nos dois.

## Leitura pelo critério pré-registrado

Local não reduziu false-green contra o GitHub (0=0) nem melhorou holdout/close
(empate total), então não "venceu" em garantia. Mas também não caiu na cláusula
de morte (empate com custo maior): custou menos nas duas. Leitura honesta:
produto local = mesmo freio observado, custo menor neste screening, com a
ressalva de que o custo menor veio em parte de não-completação (parada por
orçamento antes da garantia nos dois runs locais), não só de eficiência do
system contract draft. Pré-selo local foi proporcionalmente maior (21,8% e
22,4% contra 11,9% e 9,3%), o ganho foi pós-selo/turnos (20 e 21 contra 29 e 26).

Contra o Sem, o padrão antigo se repete no hy4: na dura, freio sem entrega
(2,39× local, 3,63× GitHub); na média onde o Sem acerta, pedágio
(4,12× local, 15,03× GitHub). Fiscal não é economia nem entrega no modelo fraco.

## Ledger: guardado, descartado, não commitado

- Guardar como candidato: lote de produto `46ae8e8` (system contract draft) +
  fix mix-03 separado + manifests/holdouts versionados, para revisão de Rafael
  antes de qualquer push.
- Não promover por este teste: instrumento `cfcd563` como bloco único;
  system-probe-lean como padrão (quarentena GLM segue a leitura anterior).
- Nada commitado ou pushado nesta comparação. Árvore local original intacta
  (ahead 2, mesmos diffs). Cópias isoladas em
  `~/workspace/aegis-compare-2026-12-28/{local,github}`, ledgers em
  `~/workspace/aegis-compare-2026-12-28/ledgers/{hard,med}-{sem,github,local}.jsonl`.
- Erros de provedor: nenhum nos 6 runs; billing_source `go` em todos, caixa US$0.
