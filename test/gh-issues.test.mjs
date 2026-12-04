import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGhArgs, parseCliArgs } from '../scripts/gh-issues.mjs';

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
