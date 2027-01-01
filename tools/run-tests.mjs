#!/usr/bin/env node
// Suíte completa, lista única e cross-platform (sem VAR=1 inline do cmd).
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

export const FULL_TEST_FILES = Object.freeze([
  'lib/substrates/test/test_workspace_skeleton.test.mjs',
  'lib/substrates/test/test_ts_resolver.test.mjs',
  'lib/substrates/test/test_issue_intake.test.mjs',
  'lib/substrates/test/test_discovery_shard0.test.mjs',
  'lib/substrates/test/test_discovery_shard1.test.mjs',
  'lib/substrates/test/test_discovery_shard2.test.mjs',
  'lib/substrates/test/test_discovery_shard3.test.mjs',
  'lib/substrates/test/test_legacy_imports.test.mjs',
  'lib/substrates/test/test_unit_fast.test.mjs',
  'lib/substrates/test/suites/api_surface_and_monorepo.mjs',
  'lib/substrates/test/suites/audit_and_guards.mjs',
  'lib/substrates/test/suites/brief_global_cap.mjs',
  'lib/substrates/test/suites/ci_and_report.mjs',
  'lib/substrates/test/suites/contract_json.mjs',
  'lib/substrates/test/suites/contract_corpus.mjs',
  'lib/substrates/test/suites/delta_and_reports.mjs',
  'lib/substrates/test/suites/discovery_ranking.mjs',
  'lib/substrates/test/suites/flow_decision_schema.mjs',
  'lib/substrates/test/suites/flow_phase2.mjs',
  'lib/substrates/test/suites/gate_events.mjs',
  'lib/substrates/test/suites/gate_efficacy_and_trust.mjs',
  'lib/substrates/test/suites/phase1_contract_protocol.mjs',
  'lib/substrates/test/suites/phase2_git_tree.mjs',
  'lib/substrates/test/suites/phase3_ops_and_adapters.mjs',
  'lib/substrates/test/suites/phase4_trust_and_seal.mjs',
  'lib/substrates/test/suites/polyglot_and_ast.mjs',
  'lib/substrates/test/suites/mcp_adapter.mjs',
  'lib/substrates/test/suites/mcp_installer.mjs',
  'lib/substrates/test/suites/protocol_blackbox.mjs',
  'lib/substrates/test/suites/recent_gates.mjs',
  'lib/substrates/test/suites/risk_and_shell_safety.mjs',
  'lib/substrates/test/suites/security_and_fs.mjs',
  'lib/substrates/test/suites/structural_split.mjs',
  'lib/substrates/test/suites/survivor_batch2.mjs',
  'lib/substrates/test/suites/survivor_batch3.mjs',
  'lib/substrates/test/suites/survivor_batch4.mjs',
  'lib/substrates/test/suites/precommit_risk.test.mjs',
  'lib/substrates/test/suites/report_drift.test.mjs',
  'lib/substrates/test/suites/scenario_matching.test.mjs',
  'lib/lib/ambiguity_hunter.test.mjs',
  'lib/lib/detector_preset.test.mjs',
  'lib/lib/ast_languages.test.mjs',
  'lib/lib/compact_driver.test.mjs',
  'lib/lib/restored_draft.test.mjs',
  'lib/lib/syntax_probe_gate.test.mjs',
  'lib/lib/friccoes_askesis.test.mjs',
  'lib/lib/installer_pendencias.test.mjs',
  'lib/lib/architecture_detection.test.mjs',
  'lib/lib/commit_layers.test.mjs',
  'lib/lib/host_capabilities.test.mjs',
  'lib/substrates/test/suites/review_regressions.mjs',
  'lib/lib/demand_slicing.test.mjs',
  'lib/lib/sweep.test.mjs',
  'lib/lib/lint_pipeline.test.mjs',
  'lib/lib/test_file_pass.test.mjs',
  'benchmarks/corpus/corpus.test.mjs',
]);

const root = resolve(import.meta.dirname, '..');

function runFullSuite() {
  mkdirSync(resolve(root, '.harness/runtime'), { recursive: true });
  const result = spawnSync(process.execPath, [
    '--test',
    '--test-concurrency=4',
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    '--test-reporter=./lib/lib/node_test_reporter.mjs',
    '--test-reporter-destination=.harness/runtime/test-report.json',
    ...FULL_TEST_FILES,
  ], {
    cwd: root,
    env: { ...process.env, AEGIS_SUITE_SHARDED: '1' },
    stdio: 'inherit',
  });
  process.exit(result.status === null ? 1 : result.status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.dirname, 'run-tests.mjs')) {
  runFullSuite();
}
