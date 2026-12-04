import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGhArgs, formatIssueView, parseCliArgs } from '../scripts/gh-issues.mjs';

test('parseCliArgs extracts command, positional args, and flags cleanly', () => {
  const parsed = parseCliArgs([
    'create',
    '--title',
    'Streaming writes amplify',
    '--body',
    'Details here',
    '--labels',
    'bug,P0,server',
  ]);
  assert.equal(parsed.command, 'create');
  assert.equal(parsed.flags.title, 'Streaming writes amplify');
  assert.equal(parsed.flags.body, 'Details here');
  assert.equal(parsed.flags.labels, 'bug,P0,server');
});

test('buildGhArgs constructs exact gh CLI invocations for list, view, create, comment, and close', () => {
  assert.deepEqual(buildGhArgs({ command: 'list', positionals: [], flags: { state: 'open', label: 'P0' } }), [
    'issue',
    'list',
    '--state',
    'open',
    '--limit',
    '50',
    '--label',
    'P0',
  ]);

  assert.deepEqual(buildGhArgs({ command: 'view', positionals: ['12'], flags: {} }), [
    'issue',
    'view',
    '12',
    '--comments',
  ]);

  assert.deepEqual(
    buildGhArgs({
      command: 'create',
      positionals: [],
      flags: { title: 'Bug A', body: 'Repro steps', labels: 'bug, P0' },
    }),
    ['issue', 'create', '--title', 'Bug A', '--body', 'Repro steps', '--label', 'bug', '--label', 'P0'],
  );

  assert.deepEqual(
    buildGhArgs({
      command: 'close',
      positionals: ['7'],
      flags: { commit: 'abc1234', note: 'Fixed and verified 27/27 tests' },
    }),
    ['issue', 'close', '7', '--comment', 'Fixed in commit `abc1234`.\n\nFixed and verified 27/27 tests'],
  );

  assert.throws(() => buildGhArgs({ command: 'create', positionals: [], flags: {} }), /--title/);
  assert.throws(() => buildGhArgs({ command: 'close', positionals: [], flags: {} }), /issue number/i);
});

test('buildGhArgs view uses --json when stdout is not a TTY so output is never empty', () => {
  assert.deepEqual(buildGhArgs({ command: 'view', positionals: ['24'], flags: {} }, { isTTY: false }), [
    'issue',
    'view',
    '24',
    '--json',
    'number,title,state,labels,body,comments,url',
  ]);
  assert.deepEqual(buildGhArgs({ command: 'view', positionals: ['24'], flags: { repo: 'o/r' } }, { isTTY: true }), [
    'issue',
    'view',
    '24',
    '--repo',
    'o/r',
    '--comments',
  ]);
});

test('formatIssueView renders title, state, labels, body, and comments as plain text', () => {
  const out = formatIssueView({
    number: 24,
    title: 'T',
    state: 'OPEN',
    url: 'http://x/24',
    labels: [{ name: 'bug' }, { name: 'P1' }],
    body: 'Body text',
    comments: [{ author: { login: 'me' }, createdAt: '2026-01-01T00:00:00Z', body: 'hello' }],
  });
  for (const s of ['#24', 'T', 'OPEN', 'bug, P1', 'Body text', 'me', 'hello', 'http://x/24']) {
    assert.ok(out.includes(s), `missing ${s}`);
  }
  assert.ok(formatIssueView({ number: 1, title: 'a', state: 'OPEN', labels: [], body: '', comments: [] }).includes('#1'));
});
