import assert from 'node:assert/strict';
import test from 'node:test';
import { listRunActivity } from '../src/server/run-activity.mjs';

test('Runs inbox includes scoped standalone activity and excludes Run-Set tasks', () => {
  const session = (sessionId, overrides = {}) => ({
    sessionId, conversationId: 'active', title: sessionId, agentId: 'mock', updatedAt: 100, ...overrides,
  });
  const runs = listRunActivity({
    conversationId: 'active',
    sessions: [
      session('waiting'), session('busy'), session('done'), session('blocked'), session('empty'),
      session('other conversation', { conversationId: 'other' }),
      session('batch task', { batchId: 'batch' }),
      session('imported', { lastSource: 'headless', conversationId: null }),
    ],
    activeTurns: new Map([['waiting', {}], ['busy', {}], ['other conversation', {}], ['batch task', {}]]),
    lastTurnResults: new Map([['done', { status: 'completed' }], ['blocked', { status: 'needs_permission' }]]),
    pendingPermissions: [{ sessionId: 'waiting', title: 'Approve workspace edit' }],
  });
  assert.deepEqual(runs.map(({ sessionId, status }) => [sessionId, status]), [
    ['waiting', 'needs_permission'], ['busy', 'running'], ['done', 'completed'],
    ['blocked', 'blocked'], ['imported', 'finished'],
  ]);
  assert.equal(runs[0].permissionTitle, 'Approve workspace edit');
});
