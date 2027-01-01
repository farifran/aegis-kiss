# Aegis

Local-first harness for IDEs with AI agents: deterministic, compact repository
discovery (evidence ceiling, explicit uncertainty), a lean sealed contract
with falsifiable `AC-*` scenarios, and a mechanical gate (`check`) binding
scope, typecheck, lint, static checks and real tests to the exact staged diff.
Focus: TypeScript/JavaScript and Python, with declared degradation elsewhere.

> **English summary.** The Portuguese [README.md](README.md) is canonical and
> ahead of this file; full translation follows once the PT text settles.
> What is new there and not yet detailed below: a system-filled contract
> draft the model only corrects, an opt-in **ambiguity hunter** (isolated
> subagent on a different model that asks at most 2 unwritten material rules
> before implementation), a syntax/probe gate that blocks broken or truncated
> JS at `close`, measured results on synthetic demands with a manual answer
> key, and an honest-limits section. Tagline: *ask first, prove after, never
> stamp a guess.*

## Install (pre-1.0, tarball)

Requires Node >= 22 and git.

```bash
# Node/TypeScript project
npm i -D ./farifran-aegis-0.1.0.tgz && npx aegis init --yes
# Python project (does not create package.json in the repo)
npm exec --yes --package=./farifran-aegis-0.1.0.tgz -- aegis init --yes
```

`init` is idempotent and never overwrites existing files without `--force`.
`--git-hook` installs a safe `pre-commit` hook (`aegis pre-commit`) if none exists, skipping commits without an active contract so trivial/`--allow` commits are never broken.
Run `aegis doctor [--json]` at any time (0 tokens, read-only) to verify Node >= 22, Git, `project.json`, `ARCHITECTURE.md`, `.gitignore` symlink hygiene, IDE adapters (including the OpenCode v2 `.js` entrypoint), and pre-commit hook safety.
CLI (`aegis brief "<demand>"`) is always the canonical bootstrap; IDE plugins and hooks are optional advisory optimizations that save turns without replacing mechanical gates.
Installation is designed for the IDE agent: `aegis init --dry-run --json`
emits the plan plus intent `questions` (data, dependencies, boundaries) when
no `ARCHITECTURE.md` exists yet; the agent asks in chat (ask-questions) and
writes with `aegis init --yes --answers answers.json`, generating the
corresponding rules deterministically. Without `--yes`, `init` only shows the
preview and exits. It also detects the operating IDE (`.opencode/`, `.agents/`,
`.claude/`, `.cursor/` or environment; `--ide <name>` declares it explicitly and
wins) and installs only that IDE's thin adapter pointing to the package in
`node_modules` (OpenCode plugin or Antigravity, Claude Code, and Cursor hooks),
never overwriting without `--force`; unknown or ambiguous IDEs get no adapter
and a clear warning. Locally detectable outdated environment
(Node <22, stale AGENTS.md block, `project.json` without `sourceRoots`,
stale adapter shim, missing git hook) surfaces as update recommendations in
the `init` preview and `status` diagnostics — never an automatic update.

## Flow

```bash
aegis brief "<demand>"          # compact brief in .harness/runtime/brief.md
# Default contract is JSON: write .harness/runtime/decision.json and
# run aegis apply (absorbs dry-run + normal-risk self-review; high risk needs
# an independent reviewer + aegis record-review PASS). contract.json is the
# source of truth; contract.md is a deterministic read-only render for sealing.
aegis next --json               # next legal step + Decision template
aegis apply                     # decision.json -> contract.json + rendered contract.md
aegis verify-contract --dry-run # validates current contract (no seal written)
aegis verify-contract           # human seal in an interactive terminal (TTY + [s/N])
aegis check                     # full mechanical gate; writes treeSha-bound pass stamp
# high risk only: aegis record-review --stage S4.2 PASS --reviewer <id> --review-digest <sha256>
aegis verify-staged             # staged index == last approved check treeSha
aegis close                     # one-command close: stage authorized files + check + staged gate
aegis pre-commit                # safe git pre-commit gate (allows non-contract commits)
aegis status [--explain]        # derived state, VERIFIED vs ATTESTED trust tree
aegis doctor                    # read-only health check for env, adapters, and hooks
aegis report [--explain]        # post-commit audit summary (Option A / LOCAL_NON_DRIFT)
```

JSON is the only contract format. `aegis next --json` reports the next legal
step and the Decision template; writing `.harness/runtime/decision.json`
(files as strings, `:novo` marks new files; scenarios as typed
`[kind, title, given, when, then]` arrays with generated `AC-1..N` ids;
`risk` omitted means normal, only `risk:"high"` escalates) and running
`aegis apply` stores `contract.json` in exactly that form plus a rendered read-only
`contract.md` with the same semantic digest (normal risk also records the
self-review; high risk still requires an independent reviewer). A
`contract.md` without a sibling `contract.json` is not a contract (orphan
render only) and is rejected with `CONTRACT_MD_ONLY`; there is no prose
parser and no migration command — submit a `decision.json` via
`observe`/`act`. Object forms, kindless scenarios, explicit `risk:"normal"`,
v1 stamps and contracts stored in older forms are invalid; re-submit and
re-seal. For long sessions, `aegis handoff` stays in the same session by default and only
writes a handoff file above its context threshold, carrying the contract and
authorized file contents instead of repeating the brief. `aegis close` works
on the JSON contract path.

`aegis check --targeted` runs only tests affected by the diff and declares
what was skipped; it never writes the pass stamp — run the full check before
committing. Trivial, well-specified changes can skip the contract with
`aegis check --allow <files>`.

High-risk contracts require an independent reviewer identity plus a review
digest for both S4.1 (`record-review PASS`) and post-check S4.2 (`record-review --stage S4.2 PASS`, bound to the verified `treeSha`). Normal-risk contracts skip mandatory `record-review PASS`. Without an IDE subagent, `tools/external-reviewer.mjs` (optional,
outside the core) queries any OpenAI-compatible endpoint, including local
Ollama, and prints only `{reviewerId, verdict, reviewDigest}`.
Trust surfaces distinguish mechanical proofs (`VERIFIED`) from human/review attestations (`ATTESTED`) under Option A (`LOCAL_NON_DRIFT`), leaving adversarial enforcement to CI + PR review.
See [docs/contrato-risco-alto.md](https://github.com/farifran/aegis-kiss/blob/main/docs/contrato-risco-alto.md) for adversarial
and mutation-style guidance when writing high-risk scenarios.

Full documentation (Portuguese): [README.md](README.md). License: Apache-2.0.
