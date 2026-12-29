import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compare, measure, pathOf, rules } from '../../scripts/check-guardrails.mjs';

const guardedFiles = [
  'scripts/check-guardrails.mjs',
  '.github/scripts/guardrail-gate.mjs',
  '.github/workflows/guardrails.yml',
];
const writeAccess = ['admin', 'maintain', 'write'];
const bypassLine =
  /^\/bypass\s+(?<rule>[a-z][a-z0-9-]*)\s+(?<fingerprint>[0-9a-f]{8})\s*:\s*(?<reason>\S.*)$/;
const nothingRose = 'No count is above the base branch.';

export function parseChanges(nameStatus) {
  const fields = nameStatus.split('\0').filter(Boolean);
  const renames = new Map();
  const changed = [];
  while (fields.length) {
    const status = fields.shift();
    if (status.startsWith('R')) {
      const [from, to] = fields.splice(0, 2);
      renames.set(from, to);
      changed.push(from, to);
    } else {
      changed.push(fields.shift());
    }
  }
  return { renames, changed };
}

function followRenames(counts, renames) {
  const renamed = {};
  for (const [rule, entries] of Object.entries(counts)) {
    renamed[rule] = {};
    for (const [key, count] of Object.entries(entries)) {
      const path = pathOf(key);
      const entry = key.slice(path.length);
      renamed[rule][`${renames.get(path) ?? path}${entry}`] = count;
    }
  }
  return renamed;
}

export function countRises(base, head, renames = new Map()) {
  const before = followRenames(measure(base), renames);
  return compare(before, measure(head)).rises;
}

function fingerprintOf(facts) {
  return createHash('sha256').update(facts.toSorted().join('\n')).digest('hex').slice(0, 8);
}

export function readBypasses(comments, canWrite) {
  const bypasses = [];
  for (const comment of comments) {
    const login = comment.user?.login;
    const body = String(comment.body ?? '');
    if (comment.user?.type !== 'User' || !canWrite(login) || !body.startsWith('/bypass')) continue;
    for (const line of body.split(/\r?\n/)) {
      const match = bypassLine.exec(line.trim());
      if (match) bypasses.push({ ...match.groups, by: login });
    }
  }
  return bypasses;
}

function riseFindings(rises) {
  const byRule = Object.groupBy(rises, (rise) => rise.rule);
  return Object.entries(byRule).map(([rule, found]) => ({
    rule,
    fingerprint: fingerprintOf(found.map((rise) => `${rise.key}=${rise.now}`)),
    lines: found.map(
      (rise) => `${JSON.stringify(rise.key)}: ${rise.now}, the base branch has ${rise.was}`,
    ),
    fix: rules[rule].fix,
  }));
}

function checkerFinding(changes) {
  return {
    rule: 'checker',
    fingerprint: fingerprintOf(changes.map((change) => `${change.path}=${change.blob}`)),
    lines: changes.map((change) => `${change.path} changed`),
    fix: 'Leave the checker, its gate and its workflow as they are.',
  };
}

export function decide(rises, checkerChanges, bypasses) {
  const findings = riseFindings(rises);
  if (checkerChanges.length) findings.push(checkerFinding(checkerChanges));
  return findings.map((finding) => ({
    ...finding,
    bypass:
      bypasses.find(
        (bypass) => bypass.rule === finding.rule && bypass.fingerprint === finding.fingerprint,
      ) ?? null,
  }));
}

function describe(finding) {
  const lines = finding.lines.map((line) => `  ${line}`);
  if (finding.bypass) {
    const { by, reason } = finding.bypass;
    return [`${finding.rule}: accepted by ${by} (${reason})`, ...lines];
  }
  return [
    `${finding.rule}: ${lines.length} to fix or accept`,
    ...lines,
    `  Fix: ${finding.fix}`,
    `  To accept: a person with write access comments "/bypass ${finding.rule} ${finding.fingerprint}: <reason>".`,
  ];
}

function report(findings) {
  return findings.length ? findings.flatMap(describe).join('\n') : nothingRose;
}

function statusDescription(findings, open) {
  if (!findings.length) return nothingRose;
  if (!open.length) return 'Every rise was accepted with a reason.';
  return open.map((finding) => `${finding.rule} ${finding.fingerprint}`).join(', ');
}

async function github(path, init) {
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${process.env.GH_TOKEN}`,
      'x-github-api-version': '2022-11-28',
    },
  });
  if (response.ok) return response.json();
  const reason = (await response.json().catch(() => null))?.message ?? response.statusText;
  throw Object.assign(
    new Error(
      `GitHub ${init?.method ?? 'GET'} ${path} failed with HTTP ${response.status}: ${reason}`,
    ),
    { status: response.status },
  );
}

async function listComments(repository, number) {
  const comments = [];
  for (let page = 1; ; page += 1) {
    const batch = await github(
      `/repos/${repository}/issues/${number}/comments?per_page=100&page=${page}`,
    );
    comments.push(...batch);
    if (batch.length < 100) return comments;
  }
}

async function permissionOf(repository, login) {
  try {
    const access = await github(
      `/repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`,
    );
    return access.permission;
  } catch (error) {
    if (error.status === 404) return 'none';
    throw error;
  }
}

async function findWriters(repository, comments) {
  const logins = new Set(comments.map((comment) => comment.user?.login).filter(Boolean));
  const writers = new Set();
  for (const login of logins)
    if (writeAccess.includes(await permissionOf(repository, login))) writers.add(login);
  return writers;
}

function blobAt(git, path) {
  try {
    return git('rev-parse', `HEAD:${path}`).trim();
  } catch {
    return 'deleted';
  }
}

async function postStatus(repository, sha, state, description) {
  await github(`/repos/${repository}/statuses/${sha}`, {
    method: 'POST',
    body: JSON.stringify({
      state,
      context: 'Guardrail baseline',
      description: description.slice(0, 140),
      target_url: `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    }),
  });
}

async function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  const number = Number(process.env.PR_NUMBER);
  if (!repository || !Number.isSafeInteger(number) || number < 1)
    throw new Error('A repository and a pull request number are required.');
  const head = resolve(process.env.GUARDRAILS_HEAD ?? 'pr');
  const base = resolve(process.env.GUARDRAILS_BASE ?? 'base');
  const git = (...args) => execFileSync('git', ['-C', head, ...args], { encoding: 'utf8' });
  const pull = await github(`/repos/${repository}/pulls/${number}`);
  const mainBranch = pull.base.repo.default_branch;
  if (pull.base.ref !== mainBranch) {
    console.log(
      `Pull request ${number} targets ${pull.base.ref}. Only pull requests into ${mainBranch} are counted.`,
    );
    return;
  }
  await postStatus(repository, pull.head.sha, 'pending', 'Counting the pull request.');
  if (git('rev-parse', 'HEAD^2').trim() !== pull.head.sha)
    throw new Error('The merge commit is older than the pull request head. Run this check again.');
  git('worktree', 'add', '--detach', base, 'HEAD^1');
  const { renames, changed } = parseChanges(
    git('diff', '--no-ext-diff', '--no-textconv', '-M', '--name-status', '-z', 'HEAD^1', 'HEAD'),
  );
  const checkerChanges = guardedFiles
    .filter((path) => changed.includes(path))
    .map((path) => ({ path, blob: blobAt(git, path) }));
  const comments = await listComments(repository, number);
  const writers = await findWriters(repository, comments);
  const findings = decide(
    countRises(base, head, renames),
    checkerChanges,
    readBypasses(comments, (login) => writers.has(login)),
  );
  const text = report(findings);
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `\`\`\`\n${text.replaceAll('`', "'")}\n\`\`\`\n`,
    );
  const open = findings.filter((finding) => !finding.bypass);
  await postStatus(
    repository,
    pull.head.sha,
    open.length ? 'failure' : 'success',
    statusDescription(findings, open),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
