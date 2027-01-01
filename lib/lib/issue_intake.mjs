import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { readSafeUtf8Text } from './safe_fs.mjs';
import { resolveSpawnInvocation } from './spawn_command.mjs';
import { buildSanitizedEnv } from './subprocess_env.mjs';
import { maxDemandBytes, maxIssueDemandBytes } from './workspace_observer.mjs';

const execFileAsync = promisify(execFile);

const noisySummaryPattern = /\b(?:logs?|stack\s*trace|trace|debug|console|output|stdout|stderr|ci\s+output|error\s+log)\b/iu;
const noisyDetailsPattern = /<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary>[\s\S]*?<\/details>/giu;
const noisyFencePattern = /(^|\n)(`{3,}|~{3,})\s*(?:log|logs|stacktrace|trace|console|output|stdout|stderr)\b[^\n]*\n[\s\S]*?\n\2[ \t]*(?=\n|$)/giu;
const htmlCommentPattern = /<!--[\s\S]*?-->/gu;
const githubIssueRefPattern = /^#?(\d+)$/u;
const githubIssueUrlPattern = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+)(?:[/?#].*)?$/iu;
const openIssueListLimit = 20;

function readErrorField(error, key) {
  return error && typeof error === 'object' && key in error ? error[key] : null;
}

function extractGhErrorReason(error) {
  if (readErrorField(error, 'code') === 'ENOENT') return 'gh_cli_unavailable';
  const stderr = readErrorField(error, 'stderr');
  if (stderr) return stderr;
  if (error instanceof Error && error.message) return error.message;
  return readErrorField(error, 'message') || 'gh_command_failed';
}

async function defaultExecGh(ghArgs, { cwd }) {
  try {
    const env = buildSanitizedEnv();
    const invocation = resolveSpawnInvocation('gh', ghArgs, { cwd, pathEnv: env['PATH'] ?? '' });
    const { stdout } = await execFileAsync(invocation.command, invocation.args, {
      cwd,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
      env,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const reason = extractGhErrorReason(error);
    throw new Error(`issue_fetch_failed:${String(reason).trim().split('\n')[0]}`);
  }
}

/**
 * Remove seções ruidosas (comentários HTML, blocos de log/stacktrace e details de debug)
 * preservando a especificação e blocos de código normativos da issue.
 */
export function stripNoisyIssueSections(body = '') {
  if (typeof body !== 'string' || body.length === 0) return '';
  let cleaned = body.replace(/\r\n?/gu, '\n');
  cleaned = cleaned.replace(htmlCommentPattern, '');
  cleaned = cleaned.replace(noisyDetailsPattern, (fullMatch, summary) => (
    noisySummaryPattern.test(summary) ? '' : fullMatch
  ));
  cleaned = cleaned.replace(noisyFencePattern, '$1');
  cleaned = cleaned.replace(/\n{3,}/gu, '\n\n').trim();
  return cleaned;
}

const invisibleUnicodePattern = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/gu;

/**
 * Remove caracteres Unicode invisíveis de controle e bidi overrides que podem
 * ocultar instruções maliciosas (indirect prompt injection) sem alterar texto legítimo.
 */
export function stripInvisibleUnicode(text = '') {
  if (typeof text !== 'string' || text.length === 0) return '';
  return text.replace(invisibleUnicodePattern, '');
}

/**
 * Formata título e corpo integral da issue como demanda única. O texto capturado
 * não é filtrado por heurísticas que possam remover conteúdo normativo.
 */
function collapseIssueTitle(title) {
  return stripInvisibleUnicode(String(title ?? '')).replace(/\s+/gu, ' ').trim();
}

function isPositiveIssueNumber(number) {
  return Number.isSafeInteger(number) && number > 0;
}

export function formatIssueDemand({ number = null, title, body = '', stripNoise = true }) {
  if (number !== null && !isPositiveIssueNumber(number)) {
    throw new Error('invalid_issue_number');
  }
  const cleanTitle = collapseIssueTitle(title);
  if (cleanTitle.length === 0) {
    throw new Error('invalid_issue_title');
  }
  const rawBody = stripInvisibleUnicode(String(body ?? '')).replace(/\r\n?/gu, '\n');
  const normalizedBody = stripNoise ? stripNoisyIssueSections(rawBody) : rawBody;
  const cleanBody = normalizedBody.trim();
  const header = number !== null ? `# Issue #${number}: ${cleanTitle}` : `# Issue: ${cleanTitle}`;
  const demandText = cleanBody.length > 0 ? `${header}\n\n${cleanBody}` : header;
  const totalBytes = Buffer.byteLength(demandText, 'utf8');
  if (totalBytes > maxIssueDemandBytes) {
    throw new Error('input_too_large');
  }
  const maxBytes = Math.min(maxIssueDemandBytes, Math.max(maxDemandBytes, totalBytes));
  return {
    demandText,
    maxBytes,
  };
}

function readLocalIssueFile(fileRef, repositoryRoot) {
  const readRes = readSafeUtf8Text(fileRef, {
    repositoryRoot,
    maxBytes: maxIssueDemandBytes * 4,
  });
  if (readRes.status === 'TOO_LARGE') {
    throw new Error('input_too_large');
  }
  if (readRes.status !== 'OK' || readRes.text === null) {
    throw new Error(`invalid_issue_reference:${fileRef}`);
  }
  const raw = readRes.text.replace(/\r\n?/gu, '\n');
  const lines = raw.split('\n');
  const headingMatch = lines[0]?.match(/^#\s+(.+)$/u);
  const title = headingMatch?.[1] ? headingMatch[1].trim() : basename(fileRef);
  const body = headingMatch?.[1] ? lines.slice(1).join('\n') : raw;
  return {
    sourceKind: 'LOCAL_FILE',
    issueRef: fileRef,
    ...formatIssueDemand({ number: null, title, body }),
  };
}

function parseGithubIssueRef(ref) {
  const numberMatch = ref.match(githubIssueRefPattern);
  const urlMatch = numberMatch ? null : ref.match(githubIssueUrlPattern);
  if (!numberMatch && !urlMatch) return null;
  const refNumber = Number((numberMatch ?? urlMatch)[1]);
  if (!isPositiveIssueNumber(refNumber)) {
    throw new Error(`invalid_issue_reference:${ref}`);
  }
  return { refNumber, ghTarget: numberMatch ? String(refNumber) : ref };
}

async function resolveExplicitIssueRef(rawRef, repositoryRoot, execGh) {
  const ref = String(rawRef ?? '').trim();
  if (ref.length === 0) {
    throw new Error('invalid_issue_reference');
  }
  const parsedRef = parseGithubIssueRef(ref);
  if (!parsedRef) {
    return readLocalIssueFile(ref, repositoryRoot);
  }
  const { refNumber, ghTarget } = parsedRef;
  const issue = await execGh(['issue', 'view', ghTarget, '--json', 'number,title,body'], { cwd: repositoryRoot });
  if (!issue || typeof issue.title !== 'string') {
    throw new Error(`issue_fetch_failed:invalid_payload_for_${ghTarget}`);
  }
  const issueNumber = issue.number ?? refNumber;
  return {
    sourceKind: 'GITHUB_ISSUE',
    issueRef: `#${issueNumber}`,
    ...formatIssueDemand({ number: issueNumber, title: issue.title, body: issue.body ?? '' }),
  };
}

async function resolveSingleOpenGithubIssue(repositoryRoot, execGh) {
  const openIssues = await execGh(
    ['issue', 'list', '--state', 'open', '--limit', String(openIssueListLimit), '--json', 'number,title'],
    { cwd: repositoryRoot },
  );
  if (!Array.isArray(openIssues) || openIssues.length === 0) {
    throw new Error('no_open_issues');
  }
  if (openIssues.length > 1) {
    const preview = openIssues
      .slice(0, 5)
      .map((item) => {
        const label = isPositiveIssueNumber(item?.number) ? `#${item.number}` : '#?';
        return `${label} ${collapseIssueTitle(item?.title).slice(0, 100)}`.trim();
      })
      .join('; ');
    const suffix = openIssues.length > 5 ? ` (+${openIssues.length - 5} more)` : '';
    // A lista é limitada: no teto, a contagem real é "pelo menos" o limite.
    const countLabel = openIssues.length >= openIssueListLimit
      ? `at least ${openIssueListLimit}`
      : `${openIssues.length}`;
    throw new Error(`multiple_open_issues:${countLabel} open issues (${preview}${suffix})`);
  }

  const target = openIssues[0];
  const issue = await execGh(
    ['issue', 'view', String(target.number), '--json', 'number,title,body'],
    { cwd: repositoryRoot },
  );
  return {
    sourceKind: 'GITHUB_ISSUE',
    issueRef: `#${issue.number ?? target.number}`,
    ...formatIssueDemand({ number: issue.number ?? target.number, title: issue.title, body: issue.body ?? '' }),
  };
}

/**
 * Resolve uma issue explícita (número, URL ou arquivo local) ou captura a única
 * issue aberta quando não houver ambiguidade. Bloqueia captura mágica se houver >1 aberta.
 * @param {string[]} args
 * @param {{ repositoryRoot?: string, execGh?: typeof defaultExecGh }} [options]
 */
export async function resolveIssueDemand(args, {
  repositoryRoot,
  execGh = defaultExecGh,
} = {}) {
  if (!Array.isArray(args) || args.length > 1) {
    throw new Error('invalid_issue_arity');
  }
  if (args.length === 1) {
    return resolveExplicitIssueRef(args[0], repositoryRoot, execGh);
  }
  return resolveSingleOpenGithubIssue(repositoryRoot, execGh);
}
