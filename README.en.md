# Aegis KISS

Local-first harness for IDEs with AI agents: deterministic, compact repository
discovery (evidence ceiling, explicit uncertainty), a lean sealed contract
with falsifiable `AC-*` scenarios, and a mechanical gate (`check`) binding
scope, typecheck, lint, static checks and real tests to the exact staged diff.
Focus: TypeScript/JavaScript and Python, with declared degradation elsewhere.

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
# write .harness/runtime/contract.md, review proportionally to risk:
aegis verify-contract --dry-run && aegis record-review PASS
aegis verify-contract           # human seal, in the terminal
aegis check                     # full mechanical gate; writes the pass stamp
aegis verify-staged             # staged index == last approved check
aegis pre-commit                # safe git pre-commit gate (allows non-contract commits)
aegis doctor                    # read-only health check for env, adapters, and hooks
aegis report                    # post-commit audit summary (HEAD + stamps)
```

`aegis check --targeted` runs only tests affected by the diff and declares
what was skipped; it never writes the pass stamp — run the full check before
committing. Trivial, well-specified changes can skip the contract with
`aegis check --allow <files>`.

High-risk contracts require an independent reviewer identity plus a review
digest. Without an IDE subagent, `tools/external-reviewer.mjs` (optional,
outside the core) queries any OpenAI-compatible endpoint, including local
Ollama, and prints only `{reviewerId, verdict, reviewDigest}`.
See [docs/contrato-risco-alto.md](docs/contrato-risco-alto.md) for adversarial
and mutation-style guidance when writing high-risk scenarios.

Full documentation (Portuguese): [README.md](README.md). License: Apache-2.0.
