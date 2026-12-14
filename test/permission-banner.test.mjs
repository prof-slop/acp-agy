import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

async function loadBanner() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/components/PermissionBanner.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('pickPrimaryOptionId chooses exactly one primary option (#21)', async () => {
  const { pickPrimaryOptionId } = await loadBanner();
  assert.equal(
    pickPrimaryOptionId([
      { optionId: 'a', name: 'Always', kind: 'allow_always' },
      { optionId: 'o', name: 'Once', kind: 'allow_once' },
    ]),
    'o',
  );
  assert.equal(
    pickPrimaryOptionId([
      { optionId: 'r1', name: 'Reject', kind: 'reject_once' },
      { optionId: 'r2', name: 'Reject always', kind: 'reject_always' },
    ]),
    null,
  );
  assert.equal(
    pickPrimaryOptionId([
      { optionId: 'a', name: 'Always', kind: 'allow_always' },
      { optionId: 'r', name: 'Reject', kind: 'reject_once' },
    ]),
    'a',
  );
  assert.equal(pickPrimaryOptionId([]), null);
});

test('PermissionBanner wires onJumpToSession and drops inline styles (#21)', () => {
  const src = readFileSync(path.resolve('src/ui/components/PermissionBanner.tsx'), 'utf8');
  assert.match(src, /onJumpToSession/);
  assert.doesNotMatch(src, /style=\{\{/);
  const app = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  // #199: the memoized banner gets a stable wrapper around openSession.
  assert.match(app, /onJumpToSession=\{stableOpenSession\}/);
  assert.match(app, /stableOpenSession = useStableCallback\(openSession\)/);
});

test('describePermissionDetail pulls the command and cwd out of JSON tool input (#95)', async () => {
  const { describePermissionDetail } = await loadBanner();

  assert.deepEqual(
    describePermissionDetail(JSON.stringify({ command: 'npm test -- --watch=false', cwd: '/work/acp-agy' })),
    { command: 'npm test -- --watch=false', cwd: '/work/acp-agy', raw: '' },
  );
  // Argv arrays are joined; `cmd` is accepted as an alias.
  assert.equal(describePermissionDetail(JSON.stringify({ cmd: ['git', 'status', '-s'] })).command, 'git status -s');
  // Remaining fields stay visible so nothing the agent asked for is hidden.
  const extra = describePermissionDetail(JSON.stringify({ command: 'ls', cwd: '/x', timeout: 5000 }));
  assert.equal(extra.command, 'ls');
  assert.match(extra.raw, /"timeout": 5000/);
  assert.doesNotMatch(extra.raw, /"command"/);
  // Non-JSON or command-less input falls back to the raw text.
  assert.deepEqual(describePermissionDetail('plain text'), { command: '', cwd: '', raw: 'plain text' });
  assert.deepEqual(describePermissionDetail(JSON.stringify({ path: '/a/b.ts' })), { command: '', cwd: '', raw: JSON.stringify({ path: '/a/b.ts' }, null, 2) });
  assert.deepEqual(describePermissionDetail(''), { command: '', cwd: '', raw: '' });
});

test('allowAlwaysHint states what Allow always covers and who decides (#95)', async () => {
  const { allowAlwaysHint } = await loadBanner();
  const options = [
    { optionId: 'o', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'a', name: 'Allow always', kind: 'allow_always' },
  ];
  assert.equal(
    allowAlwaysHint({ kind: 'execute', title: 'Run shell command: npm test', options }, 'Claude'),
    '“Allow always” is remembered by Claude for shell commands like this one. Claude decides its exact scope.',
  );
  assert.equal(
    allowAlwaysHint({ kind: 'edit', title: 'Edit a.ts', options }, 'Codex'),
    '“Allow always” is remembered by Codex for file edits like this one. Codex decides its exact scope.',
  );
  assert.equal(allowAlwaysHint({ kind: 'execute', title: 'x', options: [options[0]] }, 'Claude'), '', 'no hint without an allow_always option');
});
