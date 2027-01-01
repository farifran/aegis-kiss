import { Buffer } from 'node:buffer';
import { resolve } from 'node:path';
import process from 'node:process';
import { parseStatusArgs, parseViewArgs } from './cli_args.mjs';
import { collectReviewDeltaPacket } from './review_delta.mjs';
import { inspectHarnessDiagnostics } from './project_onboarding.mjs';
import { runProjectAudit } from './product_checker.mjs';
import { readSafeJson, removeSafePath, writeFileAtomicSafeSync } from './safe_fs.mjs';
import { buildActionEnvelope, deriveTrustState, formatTrustExplanation } from './trust_state.mjs';
import { collectViewerSnapshot, renderViewerHtml } from './viewer.mjs';
import { inspectWorkspaceFreshness } from './workspace_observer.mjs';

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function readBriefMeta(paths) {
  const readRes = readSafeJson(paths.briefMetaPath, { repositoryRoot: paths.root });
  return readRes.status === 'OK' ? readRes.value : null;
}

function buildStatusPayload({ paths, snapshot, meta, freshness, runAudit }) {
  const { contract } = snapshot;
  const riskExtras = contract.present
    ? { declaredRisk: contract.declaredRisk, riskSignals: contract.riskSignals }
    : {};
  return {
    status: snapshot.lifecycleStatus,
    ...buildActionEnvelope(snapshot),
    trust: snapshot.trust,
    briefPath: snapshot.hasBrief ? '.harness/runtime/brief.md' : null,
    contractPath: contract.present ? '.harness/runtime/contract.json' : null,
    contractVerified: contract.sealed,
    risk: contract.risk,
    ...riskExtras,
    architectureDigest: snapshot.architectureDigest,
    scenarioTrace: contract.scenarioTrace,
    workspaceFreshness: freshness.workspaceFreshness,
    observedTextFileCount: meta?.observedTextFileCount ?? null,
    diagnostics: inspectHarnessDiagnostics(paths.root),
    reviewDelta: collectReviewDeltaPacket({ repositoryRoot: paths.root, baseCommitSha: meta?.baseCommitSha ?? null }),
    ...(runAudit ? { audit: { ...runProjectAudit({ repositoryRoot: paths.root }), baseline: false, baselineNote: 'foto atual do repo: não distingue apontamento novo de antigo; compare com a baseline da instalação' } } : {}),
  };
}

export function handleStatus(paths, args = []) {
  const { runAudit, explain } = parseStatusArgs(args);
  const snapshot = deriveTrustState({ repositoryRoot: paths.root, paths, mode: 'status' });
  if (explain) {
    process.stdout.write(formatTrustExplanation(snapshot));
    return;
  }
  const meta = readBriefMeta(paths);
  const freshness = inspectWorkspaceFreshness(paths.root, meta?.sourceSnapshotDigest ?? null);
  printJson(buildStatusPayload({ paths, snapshot, meta, freshness, runAudit }));
}

export function handleView(paths, args = []) {
  const { outPath } = parseViewArgs(args);
  const html = renderViewerHtml(collectViewerSnapshot(paths.root));
  if (outPath === '-') {
    process.stdout.write(html);
    return;
  }
  const target = outPath ? resolve(paths.root, outPath) : resolve(paths.runtimeDir, 'viewer.html');
  writeFileAtomicSafeSync(target, html, { repositoryRoot: paths.root });
  const rel = target.startsWith(`${paths.root}/`) ? target.slice(paths.root.length + 1) : target;
  process.stdout.write(`[AEGIS][VIEW] OK ${rel} (${Buffer.byteLength(html, 'utf8')} B) somente-leitura\n`);
}

export async function handleClean(paths, args = []) {
  if (args.length > 0) {
    throw new Error(`unknown_argument:${args[0]}`);
  }
  try {
    removeSafePath(paths.runtimeDir, {
      repositoryRoot: paths.root,
      recursive: true,
      throwOnUnsafe: true,
    });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('unsafe_remove_path:')) {
      throw new Error('unsafe_runtime_symlink');
    }
    throw error;
  }
  process.stdout.write('[AEGIS] clean=PASS runtime_reset=1 product_preserved=1\n');
}
