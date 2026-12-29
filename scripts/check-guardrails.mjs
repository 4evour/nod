import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repository = resolve(import.meta.dirname, '..');
const baselineFile = 'scripts/guardrails-baseline.json';
const baselinePath = resolve(repository, baselineFile);
const raiseFlag = '--raise=';
const codeFile = /\.[cm]?[jt]sx?$/;
const lintConfig = '.oxlintrc.json';
const lintIgnore = '.eslintignore';
const gitIgnore = /(?:^|\/)\.gitignore$/;
const anyLintConfig = /(?:^|\/)(?:\.oxlintrc\.jsonc?|oxlint\.config\.[cm]?[jt]s)$/;
const disableComment =
  /(?:\/\/+|\/\*+|^[ \t]*\*?)[ \t]*(?<directive>(?:oxlint|eslint)-disable[a-z-]*|@ts-(?:ignore|expect-error|nocheck))(?<rest>[^\n]*)/gm;
const lintCategories = [
  'correctness',
  'suspicious',
  'pedantic',
  'perf',
  'style',
  'restriction',
  'nursery',
];
const defaultLintPlugins = ['unicorn', 'typescript', 'oxc'];
const lintPlugins = [
  ...defaultLintPlugins,
  'react',
  'react-perf',
  'jsx-a11y',
  'import',
  'promise',
  'node',
  'jsdoc',
  'jest',
  'vitest',
  'nextjs',
  'vue',
];

function isError(setting) {
  const level = Array.isArray(setting) ? setting[0] : setting;
  return ['error', 'deny', 2].includes(level);
}

function notErrors(settings) {
  return Object.keys(settings ?? {}).filter((name) => !isError(settings[name]));
}

function weakenedLintEntries(config) {
  const overrides = (config.overrides ?? []).flatMap((override) => {
    const files = (override.files ?? []).join(',');
    return notErrors(override.rules).map((name) => `${files}:${name}`);
  });
  const categories = lintCategories.filter((name) => !isError(config.categories?.[name]));
  const plugins = config.plugins ?? defaultLintPlugins;
  return [
    ...notErrors(config.rules),
    ...overrides,
    ...categories.map((name) => `category:${name}`),
    ...lintPlugins.filter((name) => !plugins.includes(name)).map((name) => `plugin:${name}`),
    ...(config.ignorePatterns ?? []).map((pattern) => `ignore:${pattern}`),
    ...[config.extends ?? []].flat().map((path) => `extends:${path}`),
  ];
}

const eachOnce = (names) => Object.fromEntries(names.map((name) => [name, 1]));

function lintSwitchedOff(text, path) {
  if (path === lintConfig) return eachOnce(weakenedLintEntries(JSON.parse(text || '{}')));
  if (path !== lintIgnore) return 1;
  const patterns = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  return eachOnce(patterns.map((pattern) => `ignore:${pattern}`));
}

function disabledChecks(text) {
  const found = {};
  for (const { groups } of text.matchAll(disableComment)) {
    const listed = groups.directive.startsWith('@') ? '' : groups.rest.split(/\*\/|--/)[0];
    const names = listed
      .split(/[\s,]+/)
      .filter(Boolean)
      .toSorted()
      .join(',');
    const name = names ? `${groups.directive} ${names}` : groups.directive;
    found[name] = (found[name] ?? 0) + 1;
  }
  return found;
}

export const rules = {
  'lint-off': {
    fix: 'Keep every Oxlint rule, category and plugin on in the root .oxlintrc.json and fix the code it reports. Do not lower a rule to a warning, remove the config, or add a second config, an extends entry, an ignore pattern or a .gitignore entry that hides a tracked file.',
    perLayer: false,
    appliesTo: (path) => path === lintIgnore || anyLintConfig.test(path),
    count: lintSwitchedOff,
  },
  'lint-disable': {
    fix: 'Remove the comment that switches the check off and fix what the lint rule or the type checker reports.',
    perLayer: true,
    appliesTo: (path) => codeFile.test(path),
    count: disabledChecks,
  },
};

const rulesFor = (path) => Object.entries(rules).filter(([, rule]) => rule.appliesTo(path));

export const changesCounts = (path) =>
  rulesFor(path).length > 0 || gitIgnore.test(path) || path === baselineFile;

function gitPaths(root, args, workTree) {
  const listed = execFileSync(
    'git',
    [...(workTree ? [`--work-tree=${workTree}`] : []), 'ls-files', '-z', ...args],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return listed.split('\0').filter(Boolean);
}

function copyOfIndex(root, paths) {
  const copy = mkdtempSync(join(tmpdir(), 'guardrails-'));
  execFileSync('git', ['checkout-index', '-z', '--stdin', `--prefix=${copy}/`], {
    cwd: root,
    input: paths.join('\0'),
  });
  return copy;
}

function textOf(root, path) {
  const file = resolve(root, path);
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, 'utf8') : null;
}

function keyed(path, counted) {
  if (typeof counted === 'number') return { [path]: counted };
  return Object.fromEntries(
    Object.entries(counted).map(([name, count]) => [`${path}#${name}`, count]),
  );
}

export const pathOf = (key) => key.split('#')[0];

export function measure(root = repository, { staged = false } = {}) {
  const all = gitPaths(root, staged ? [] : ['-co', '--exclude-standard']);
  const listed = all.filter((path) => rulesFor(path).length);
  const files = staged ? copyOfIndex(root, all.filter(changesCounts)) : root;
  const counts = Object.fromEntries(Object.keys(rules).map((id) => [id, {}]));
  try {
    for (const path of new Set([lintConfig, ...listed])) {
      const text = textOf(files, path);
      if (text === null && path !== lintConfig) continue;
      for (const [id, rule] of rulesFor(path)) {
        for (const [key, count] of Object.entries(keyed(path, rule.count(text ?? '', path))))
          if (count > 0) counts[id][key] = count;
      }
    }
    for (const path of gitPaths(root, ['-ci', '--exclude-standard'], staged && files))
      if (codeFile.test(path)) counts['lint-off'][`${path}#gitignored`] = 1;
  } finally {
    if (staged) rmSync(files, { recursive: true, force: true });
  }
  return counts;
}

function layerOf(key) {
  const folders = pathOf(key).split('/').slice(0, -1);
  const depth = folders[0] === 'src' && folders[1] === 'web' ? 3 : 2;
  return folders.slice(0, depth).join('/') || '.';
}

export function sumPerLayer(counts) {
  const summed = {};
  for (const [id, rule] of Object.entries(rules)) {
    summed[id] = {};
    for (const [key, count] of Object.entries(counts[id] ?? {})) {
      const target = rule.perLayer ? layerOf(key) : key;
      summed[id][target] = (summed[id][target] ?? 0) + count;
    }
  }
  return summed;
}

const sortedKeys = (left, right) =>
  [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();

export function compare(allowed, current) {
  const rises = [];
  const drops = [];
  for (const rule of sortedKeys(allowed, current)) {
    const was = allowed[rule] ?? {};
    const now = current[rule] ?? {};
    for (const key of sortedKeys(was, now)) {
      const change = { rule, key, was: was[key] ?? 0, now: now[key] ?? 0 };
      if (change.now > change.was) rises.push(change);
      if (change.now < change.was) drops.push(change);
    }
  }
  return { rises, drops };
}

function filesInLayer(fileCounts, layer) {
  return Object.entries(fileCounts)
    .filter(([key]) => layerOf(key) === layer)
    .map(([key, count]) => `    ${key}: ${count}`);
}

function explain(rises, fileCounts) {
  const lines = [];
  for (const [id, rule] of Object.entries(rules)) {
    const found = rises.filter((rise) => rise.rule === id);
    if (!found.length) continue;
    lines.push(`${id}: ${found.length} above the baseline`);
    for (const rise of found) {
      lines.push(`  ${rise.key}: ${rise.now}, the baseline allows ${rise.was}`);
      if (rule.perLayer) lines.push(...filesInLayer(fileCounts[id], rise.key));
    }
    lines.push(`  Fix: ${rule.fix}`);
  }
  return lines.join('\n');
}

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

export function validBaseline(baseline) {
  if (!isRecord(baseline)) throw new Error(`${baselineFile} must hold one object per rule.`);
  for (const [rule, entries] of Object.entries(baseline)) {
    if (!isRecord(entries))
      throw new Error(`${baselineFile} must hold an object of counts for ${rule}.`);
    for (const [key, count] of Object.entries(entries)) {
      if (!Number.isSafeInteger(count) || count < 0)
        throw new Error(
          `${baselineFile} has ${JSON.stringify(count)} for ${rule} "${key}". A count is a whole number.`,
        );
    }
  }
  return baseline;
}

function readBaseline() {
  return existsSync(baselinePath)
    ? validBaseline(JSON.parse(readFileSync(baselinePath, 'utf8')))
    : {};
}

const sortKeys = (object) =>
  Object.fromEntries(
    Object.keys(object)
      .sort()
      .map((key) => [key, object[key]]),
  );

function writeBaseline(baseline) {
  const sorted = sortKeys(baseline);
  for (const rule of Object.keys(sorted)) sorted[rule] = sortKeys(sorted[rule]);
  writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`);
}

function check() {
  const fileCounts = measure();
  const { rises, drops } = compare(readBaseline(), sumPerLayer(fileCounts));
  if (rises.length) {
    console.error(explain(rises, fileCounts));
    console.error(
      '\nFix these. Only a person with write access can accept a rise, with a /bypass comment on the pull request.',
    );
  }
  if (drops.length) {
    const entries = drops.length === 1 ? 'entry is' : 'entries are';
    console.error(
      `${drops.length} baseline ${entries} lower now. Run pnpm run lint:baseline and commit ${baselineFile}.`,
    );
  }
  if (rises.length || drops.length) return 1;
  console.log('Guardrail baseline checks passed.');
  return 0;
}

function update(mayRise, staged) {
  const fileCounts = measure(repository, { staged });
  const next = sumPerLayer(fileCounts);
  const { rises } = compare(readBaseline(), next);
  const refused = rises.filter((rise) => !mayRise.has(rise.rule));
  for (const rise of refused) {
    if (rise.was > 0) next[rise.rule][rise.key] = rise.was;
    else delete next[rise.rule][rise.key];
  }
  writeBaseline(next);
  if (!refused.length) return 0;
  console.error(explain(refused, fileCounts));
  console.error(
    '\nThe baseline only goes down. A person who accepts a rise runs this with --raise=<rule>.',
  );
  return 1;
}

function main(args) {
  if (!args.includes('--update')) return check();
  const mayRise = args
    .filter((arg) => arg.startsWith(raiseFlag))
    .flatMap((arg) => arg.slice(raiseFlag.length).split(','));
  return update(new Set(mayRise), args.includes('--staged'));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  process.exitCode = main(process.argv.slice(2));
