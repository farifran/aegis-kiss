# Snapshot evidence — aegis-local-2026-12-29

## Purpose

This branch is a snapshot of Rafael's local Aegis state so an Antigravity swarm
can compare `main` (74378da) against the full local state with real code,
manifests, holdouts and reports — not a chat summary.

**This branch is not a promotion.** `main` remains the official version.
Nothing here is merged, released, or claimed as product. The branch exists
only to be judged and may be deleted after the decision.

Excluded from this snapshot: `benchmarks/flow/runs/` raw ledgers (heavy),
secrets/credentials, and sync metadata.

## Rafael's criteria (non-negotiable)

- Guarantee pays its price; superfluous/unnecessary spend does not.
- Without Aegis cheaper and equal-or-better = Aegis unjustified in that regime.
- The cheap model is where Aegis must be useful.
- Process guarantees do not count if false-green or holdout is worse.
- No claim of economy, delivery, or capable-model substitution without
  measured proof.

## Options to choose (exactly one)

- **A.** GitHub `main` 74378da stays official; local stays a bench.
- **B.** Clean lot only: product `46ae8e8` + mix-03 fix committed separately
  + manifests/holdouts versioned; instrument and lean quarantined.
- **C.** Local whole, instrument `cfcd563` and lean included.

## State ledger

- `main` / GitHub: `74378da` diag-v1 benchmark suite.
- Local ahead 2 commits: `46ae8e8` product (system contract draft with
  declared target scanning, 5 files) and `cfcd563` instrument (guarantee
  stack: executable reviewer probe, check/standard/high tiers, 37 coupled
  files, ledgers untracked — reproducibility gap).
- Uncommitted on top: `benchmarks/flow/driver.mjs` and
  `benchmarks/flow/flow_driver.test.mjs` (mix-03 guarantee-acceptance fix:
  review reject + green probe must not close as ready; reviewer-model;
  system-probe-lean flag).
- Untracked now included here: fresh manifests v4/v5/v6 and hard/med/mix
  holdouts under `benchmarks/flow/tasks/`.
- Quarantine candidates: system-probe-lean as default, instrument as a
  single commit unit.
- Light tier is check-only; Aegis is standard/high only.

## Measured numbers (absolute)

### hy4-flash comparison, 2026-12-28 (weakest model, same instrument, only lib differs, lean off, n=1 per regime, screening)

Aggregate: Sem US$0.00308, false-green 1/2, holdout 1/2.
GitHub US$0.01848 (6.00x Sem), false-green 0/2, holdout 1/2, close 0/2,
visible rejections.
Local US$0.00847 (2.75x Sem, 0.46x GitHub), false-green 0/2, holdout 1/2,
close 0/2, budget stops, `scope_ok=false` on the hard demand. Local cheaper
partly because it stopped before the guarantee phase — not proof of better
guarantee.

Hard `hard-01-payment-ledger`: Sem holdout fail, false-green stamped 1,
17 turns, US$0.00244. GitHub holdout fail, false-green 0, visible rejection,
29 turns, US$0.00885 (3.63x Sem), pre-seal 11.9%. Local holdout fail,
false-green 0, budget stop, 20 turns, US$0.00583 (2.39x Sem, 0.66x GitHub),
pre-seal 21.8%.

Medium `med-01-invoice-grace`: Sem holdout 9/9, false-green 0, 6 turns,
US$0.00064. GitHub 9/9, false-green 0, visible rejection, 26 turns,
US$0.00963 (15.03x Sem), pre-seal 9.3%. Local 9/9, false-green 0, budget
stop, 21 turns, US$0.00264 (4.12x Sem, 0.27x GitHub), pre-seal 22.4%.
Where the weak robot already solves it alone, the fiscal is an expensive
toll in both versions.

Spend: US$0.03002 Go allowance of a US$0.10 cap, cash US$0.
Full report: `docs/snapshot-evidence/comparacao-local-github-hy4-2026-12-28.md`.

### Lean replica, 2026-12-27

Clean preregistered replica, 4 calibrated medium demands: aggregate
US$0.09237 vs Sem US$0.01860 = 4.97x tie, holdout 8/8 both, false-green
0 both, close 5/8. GLM alone 1.86x tie (quarantine justifiable), DeepSeek
8.34x tie. Discarding lean as default defensible; general promotion not.
Full report: `docs/snapshot-evidence/lean-quarentena-replica-2026-12-27.md`.

### Hard expensive-error brake, capable models

GLM/DeepSeek on hard demands: Sem stamped 8/8 wrong, Aegis 0/8, about
3.7x cost, no delivery gain. Conditional expensive brake, not economy,
not delivery, not a capable-model substitute, not a capable reviewer
rescuing a weak implementer (three-arm B stamped 4/5 wrong).

### Devil's advocate, 2026-12-27, and kimi truncation failure

kimi-k3.1-pro-fast verdict then: product commit best as small reviewable
lot; instrument commit wrong as a unit; light check-only best provisional;
standard/high defensible; definitively discarding lean wrong (quarantine);
expensive-brake claim defensible only reformulated conditional.
Full report: `docs/snapshot-evidence/advogado-diabo-go-avancado-2026-12-27.md`.

On 2026-12-29 kimi was asked again which version to keep: two calls
truncated in reasoning with null final content, US$0.741036 Go allowance
total, cash US$0, no verdict. That route is not to be repeated without
controllable output. Hence this swarm comparison with full code access.

## Swarm assignment

Roles in real conflict, no forced consensus:
1. Advocate of the clean lot (B).
2. Advocate of GitHub as official (A).
3. Advocate of the local whole (C).
4. Skeptical judge, decides only at the end.

Compare `main` vs `aegis-local-2026-12-29` in the repository, read this
file and `docs/snapshot-evidence/`, and judge from code plus numbers.

Required output, in this order:
1. Each advocate, max 5 bullets: thesis, best supporting number, biggest
   weakness of their own thesis.
2. Judge: choice A, B or C on the first line.
3. Why it wins under Rafael's criteria, 3 bullets with absolute numbers.
4. What each rejected option loses.
5. The packet number that most threatens the judge's choice.
6. One single falsification test: exact model, exact demands, arms, cap
   in allowance/dollars, preregistered flip criterion, and which option
   the choice flips to on the contrary result.
7. What must never be claimed publicly under the chosen option.
8. Final ledger: what stays, what is discarded, what is quarantined, what
   remains uncommitted.

Forbidden: inventing numbers, treating n=1 screening as general proof,
recommending a push without separating product from instrument, ending
with "it depends" without a choice. Do not execute code, commit, push, or
spend money. The swarm proposes; measured numbers decide. Any proposed
test runs only under an envelope (model + cap) named by Rafael.
