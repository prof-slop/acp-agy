// #171: OpenCode advertises the same visible model name under multiple providers
// (e.g. `opencode/muse-ember-1.1-free` and `opencode-go/muse-ember-1.1-free`, whose
// names differ only in the stripped "OpenCode API /" vs "OpenCode Go /" prefix).
// Advertised models are deduped by stripped visible name, keeping the first entry,
// for every model; a requested deduped-away provider/model ID remaps to the kept
// entry so saved sessions and explicit model choices still resolve.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractSessionMeta, normalizeModelSelection } from '../src/server/acp-connection.mjs';

// Mirror of the real OpenCode ACP model config (probe): 3 stripped-name collisions.
const OPENCODE_OPTIONS = [
  { value: 'anthropic/claude-opus-5-5', name: 'Anthropic / Claude Opus 5.5' },
  { value: 'opencode/muse-ember-1.1-free', name: 'OpenCode API / Muse Ember 1.1 Free' },
  { value: 'opencode/subq-savant-1.4-free', name: 'OpenCode API / SubQ Savant 1.4 Free' },
  { value: 'opencode-go/muse-ember-1.1-free', name: 'OpenCode Go / Muse Ember 1.1 Free' },
  { value: 'opencode-go/subq-savant-1.4-free', name: 'OpenCode Go / SubQ Savant 1.4 Free' },
  { value: 'opencode-go/grok-4.7', name: 'OpenCode Go / Grok 4.7' },
  { value: 'xai/grok-4.7', name: 'SpaceXSI / Grok 4.7' },
  // Distinct stripped name ("SubQ Savant 1.4" vs "... 1.4 Free") must be kept.
  { value: 'subq/subq-savant-1.4', name: 'SubQ / SubQ Savant 1.4' },
];

test('extractSessionMeta dedupes config models by stripped name, keeping first (#171)', () => {
  const meta = extractSessionMeta({
    configOptions: [
      { id: 'model', category: 'model', currentValue: 'opencode-go/muse-ember-1.1-free', options: OPENCODE_OPTIONS },
    ],
  });
  assert.deepEqual(
    meta.models.map((m) => m.id),
    [
      'anthropic/claude-opus-5-5',
      'opencode/muse-ember-1.1-free',
      'opencode/subq-savant-1.4-free',
      'opencode-go/grok-4.7',
      'subq/subq-savant-1.4',
    ],
  );
  // A current model pointing at a deduped-away alias canonicalizes to the kept entry.
  assert.equal(meta.currentModelId, 'opencode/muse-ember-1.1-free');
});

test('extractSessionMeta dedupes legacy availableModels by stripped name, case-insensitively (#171)', () => {
  const meta = extractSessionMeta({
    models: {
      currentModelId: 'other/model-x',
      availableModels: [
        { modelId: 'acme/model-x', name: 'Acme / Model X' },
        { modelId: 'other/model-x', name: 'Other / model x' },
        { modelId: 'other/model-y', name: 'Other / Model Y' },
      ],
    },
  });
  assert.deepEqual(meta.models.map((m) => m.id), ['acme/model-x', 'other/model-y']);
  assert.equal(meta.currentModelId, 'acme/model-x');
});

test('normalizeModelSelection remaps a deduped-away provider/model ID to the kept entry (#171)', () => {
  const models = extractSessionMeta({
    configOptions: [{ id: 'model', category: 'model', currentValue: 'opencode/muse-ember-1.1-free', options: OPENCODE_OPTIONS }],
  }).models;
  assert.deepEqual(normalizeModelSelection('opencode-go/muse-ember-1.1-free', null, models), {
    model: 'opencode/muse-ember-1.1-free',
    effort: null,
    normalized: true,
  });
  assert.deepEqual(normalizeModelSelection('xai/grok-4.7', null, models), {
    model: 'opencode-go/grok-4.7',
    effort: null,
    normalized: true,
  });
  // Legacy compound spec on a deduped alias splits, then remaps.
  assert.deepEqual(normalizeModelSelection('opencode-go/muse-ember-1.1-free[low]', null, models), {
    model: 'opencode/muse-ember-1.1-free',
    effort: 'low',
    normalized: true,
  });
  // Kept IDs and unknown models are untouched.
  assert.deepEqual(normalizeModelSelection('opencode-go/grok-4.7', null, models), {
    model: 'opencode-go/grok-4.7',
    effort: null,
    normalized: false,
  });
  assert.deepEqual(normalizeModelSelection('acme/model-z', null, models), {
    model: 'acme/model-z',
    effort: null,
    normalized: false,
  });
});
