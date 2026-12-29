import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { compare, measure, sumPerLayer, validBaseline } from '../../scripts/check-guardrails.mjs';
import { countRises, decide, parseChanges, readBypasses } from './guardrail-gate.mjs';

const comment = (directive) => `//${' '}${directive}\n`;
const disable = comment('oxlint-disable');
const strict = {
  correctness: 'error',
  suspicious: 'error',
  pedantic: 'error',
  perf: 'error',
  style: 'error',
  restriction: 'error',
  nursery: 'error',
};

function tree(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'guardrails-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', root]);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const person = (login, body) => ({ user: { type: 'User', login }, body });
const writer = (login) => login === 'owner';

test('a new violation fails even when the pull request removes another one', (t) => {
  const base = tree(t, { 'src/server/a.ts': disable, 'src/server/b.ts': '' });
  const head = tree(t, { 'src/server/a.ts': '', 'src/server/b.ts': disable });
  assert.deepEqual(compare(sumPerLayer(measure(base)), sumPerLayer(measure(head))), {
    rises: [],
    drops: [],
  });
  assert.deepEqual(countRises(base, head), [
    { rule: 'lint-disable', key: 'src/server/b.ts#oxlint-disable', was: 0, now: 1 },
  ]);
});

test('one switched-off check swapped for another is a new violation', (t) => {
  const file = 'src/server/a.ts';
  const base = tree(t, { [file]: 'export const note = "never add eslint-disable";\n' });
  const accepted = tree(t, { [file]: comment('oxlint-disable-next-line no-debugger') });
  const swapped = tree(t, { [file]: comment('@ts-nocheck') });
  const widened = tree(t, { [file]: comment('oxlint-disable-next-line no-debugger, no-eval') });
  const fingerprint = (head) => decide(countRises(base, head), [], [])[0].fingerprint;
  assert.notEqual(fingerprint(swapped), fingerprint(accepted));
  assert.deepEqual(
    countRises(accepted, swapped).map((rise) => rise.key),
    [`${file}#@ts-nocheck`],
  );
  assert.equal(countRises(accepted, widened).length, 1);
});

test('lint weakened outside the rule list is a rise', (t) => {
  const code = { 'src/server/a.ts': '' };
  const config = (extra) => JSON.stringify({ categories: strict, plugins: ['react'], ...extra });
  const base = tree(t, { ...code, '.oxlintrc.json': config() });
  const risen = (files) => countRises(base, tree(t, files)).map((rise) => rise.key);
  assert.deepEqual(risen({ ...code, '.oxlintrc.json': config({ plugins: [] }) }), [
    '.oxlintrc.json#plugin:react',
  ]);
  assert.deepEqual(risen({ ...code, '.oxlintrc.json': config({ extends: ['./loose.json'] }) }), [
    '.oxlintrc.json#extends:./loose.json',
  ]);
  assert.deepEqual(risen({ ...code, '.oxlintrc.json': config(), 'src/.oxlintrc.jsonc': '{}' }), [
    'src/.oxlintrc.jsonc',
  ]);
  assert.deepEqual(risen({ ...code, '.oxlintrc.json': config(), '.eslintignore': 'src/**\n' }), [
    '.eslintignore#ignore:src/**',
  ]);
  assert.equal(risen(code).includes('.oxlintrc.json#category:correctness'), true);
  const hidden = tree(t, { ...code, '.oxlintrc.json': config(), '.gitignore': 'src/server\n' });
  execFileSync('git', ['-C', hidden, 'add', '--force', '.']);
  assert.deepEqual(
    countRises(base, hidden).map((rise) => rise.key),
    ['src/server/a.ts#gitignored'],
  );
});

test('the pre-commit count reads what is staged', (t) => {
  const root = tree(t, { 'src/server/a.ts': disable });
  execFileSync('git', ['-C', root, 'add', '.']);
  writeFileSync(join(root, 'src/server/a.ts'), '');
  writeFileSync(join(root, 'src/server/b.ts'), disable);
  writeFileSync(join(root, '.gitignore'), 'src/server/a.ts\n');
  const staged = measure(root, { staged: true });
  assert.deepEqual(Object.keys(staged['lint-disable']), ['src/server/a.ts#oxlint-disable']);
  assert.equal(Object.hasOwn(staged['lint-off'], 'src/server/a.ts#gitignored'), false);
  assert.equal(Object.hasOwn(measure(root)['lint-off'], 'src/server/a.ts#gitignored'), true);
  execFileSync('git', ['-C', root, 'add', '.gitignore']);
  writeFileSync(join(root, '.gitignore'), '');
  assert.equal(
    Object.hasOwn(measure(root, { staged: true })['lint-off'], 'src/server/a.ts#gitignored'),
    true,
  );
  assert.deepEqual(Object.keys(measure(root)['lint-disable']), ['src/server/b.ts#oxlint-disable']);
});

test('a file name cannot start a workflow command in the run log', () => {
  const key = '::add-mask::a.ts\n::error::b.ts#oxlint-disable';
  const [{ lines }] = decide([{ rule: 'lint-disable', key, was: 0, now: 1 }], [], []);
  assert.equal(
    lines.some((line) => /[\r\n]/.test(line) || line.trimStart().startsWith('::')),
    false,
  );
});

test('a baseline count that is not a whole number is refused', () => {
  assert.throws(() => validBaseline({ 'lint-disable': { 'src/server': '1' } }));
  assert.throws(() => validBaseline({ 'lint-disable': 3 }));
  assert.doesNotThrow(() => validBaseline({ 'lint-disable': { 'src/server': 1 } }));
});

test('a renamed file keeps its count and a rule switched off is named', (t) => {
  const base = tree(t, {
    'src/server/a.ts': disable,
    '.oxlintrc.json': JSON.stringify({
      categories: strict,
      rules: { eqeqeq: 'off', curly: 'error' },
    }),
  });
  const head = tree(t, {
    'src/web/pages/c.ts': disable,
    '.oxlintrc.json': JSON.stringify({
      categories: strict,
      rules: { eqeqeq: 'error', curly: 'warn' },
    }),
  });
  const { renames, changed } = parseChanges(
    ['R100', 'src/server/a.ts', 'src/web/pages/c.ts', 'M', '.oxlintrc.json', ''].join('\0'),
  );
  assert.deepEqual(changed, ['src/server/a.ts', 'src/web/pages/c.ts', '.oxlintrc.json']);
  assert.deepEqual(countRises(base, head, renames), [
    { rule: 'lint-off', key: '.oxlintrc.json#curly', was: 0, now: 1 },
  ]);
  assert.equal(countRises(base, head).length, 2);
});

test('a bypass needs write access, the rule, the listed violations and a reason', () => {
  const rises = [{ rule: 'lint-disable', key: 'src/server/b.ts', was: 0, now: 1 }];
  const [{ fingerprint }] = decide(rises, [], []);
  const accept = `/bypass lint-disable ${fingerprint}: the generated client needs it`;
  const open = (comments, found = rises, checker = []) =>
    decide(found, checker, readBypasses(comments, writer))
      .filter((finding) => !finding.bypass)
      .map((finding) => finding.rule);
  assert.deepEqual(open([person('owner', accept)]), []);
  assert.deepEqual(open([person('guest', accept)]), ['lint-disable']);
  assert.deepEqual(open([person('owner', `Looks fine.\n${accept}`)]), ['lint-disable']);
  assert.deepEqual(open([{ user: { type: 'Bot', login: 'owner' }, body: accept }]), [
    'lint-disable',
  ]);
  assert.deepEqual(open([person('owner', `/bypass lint-disable ${fingerprint}:`)]), [
    'lint-disable',
  ]);
  assert.deepEqual(open([person('owner', '/bypass lint-disable: no list named')]), [
    'lint-disable',
  ]);
  assert.deepEqual(
    open(
      [person('owner', accept)],
      [...rises, { rule: 'lint-disable', key: 'src/server/c.ts', was: 0, now: 1 }],
    ),
    ['lint-disable'],
  );
  assert.deepEqual(
    open([person('owner', accept)], rises, [{ path: 'scripts/check-guardrails.mjs', blob: 'abc' }]),
    ['checker'],
  );
});
