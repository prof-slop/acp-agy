# ACP Side-Pane Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add conversation-scoped tabs, a native ACP `thought_level` Effort selector, collapsible multi-tool groups, and an A1 auto-scrolling thought streamer with refined scrollbars to the `acp-agy` side pane (GitHub Issue `#43`).

**Architecture:** Extend `stores.mjs` with optional `conversationId` + effort fields and clear `conversationId` when a workspace is pinned; extract `thought_level` config options in `acp-connection.mjs` and propagate per-session effort/config updates and `conversationId`-change detection through `acp-hub.mjs`; update `TopBar.tsx`, `Composer.tsx`, `Transcript.tsx`, `App.tsx`, and `styles.css` to render the conversation tab strip, dynamic Effort pill, collapsible multi-tool groups, and A1 auto-scrolling thought streamer.

**Tech Stack:** Node.js ESM (`src/server/*.mjs`), React 19 + TypeScript (`src/ui/*.tsx`), esbuild single-file bundle (`dist/app.html`), `node:test` + `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-12-05-side-pane-redesign-design.md`

## Global Constraints

- `dist/app.html` must stay self-contained, CSP-clean, and within the existing 620 KB build test budget (`test/ui-build.test.mjs`).
- `npx tsc --noEmit` must exit with 0 errors and all existing 103 tests must remain passing (including `#23` focus rules, `#26` lazy tool-detail rendering, `#33` `session/load` replay suppression, `#39` `.ctrl-pill-label` `max-width: 150px` / Composer tests, and `#42` post-turn background streams).
- Backward-compatible with existing `sessions.json` and `prefs.json` files lacking `conversationId`, `effortByKey`, `effortConfigId`, or `effortValue`.
- Light & Dark host theme compatibility via `light-dark(...)` / `color-mix(...)` tokens; keyboard navigation and ARIA roles (`role="tablist"`/`"tab"`, `role="menu"`/`"menuitemradio"`, `aria-expanded`) on all new controls.
- Follow `AGENTS.md`: atomic Conventional Commits referencing `#43`, mandatory separate `docs:` changelog commit after implementation, close `#43` with commit SHA + verification summary, and **never** run `git push`.

## Review Focus

1. **Switching Antigravity conversations inside the same workspace (`cwd` unchanged, `conversationId` changed):** `checkWorkspaceChanged()` must emit `workspace/changed` and clear a mismatched `focusedSessionId`, and `bootstrap()` must not pull another conversation's transcript into the new conversation (pinned in Task 2 tests).
2. **Pinned or `cwd`-overridden workspace while a hook `conversationId` exists:** `workspaceStore.getActiveState()` (when `pinned`) and `hub.bootstrap({ cwd })` (when `cwd` differs) must clear `conversationId` to `null` so tabs fall back to workspace sessions instead of rendering empty (pinned in Tasks 1 & 2 tests).
3. **Switching models in an active tab when effort options change or disappear:** `configureSession({ sessionId, modelId })` must restore saved `effortByKey["${agentId}:${newModelId}"]` when valid, or fall back to the new model's advertised default / `null` and clear stale `SessionRecord.effortValue` so reloads never apply the old model's effort (pinned in Task 2 tests).
4. **Opening a legacy / other-conversation session from the `▾` history popover:** `TopBar` must keep the opened session visible as an active tab without mutating its stored `conversationId`, and preserve `createdAt` ascending tab order when turns finish (pinned in Task 3 tests).
5. **User fighting with live ThoughtRow / ToolGroup state:** Manually collapsing or expanding a streaming `ThoughtRow` or scrolling up inside it must survive subsequent streaming deltas without snapping back, and `streaming: true -> false` must auto-collapse only `'live'` mode while keeping `'expanded'` open; multi-tool groups must auto-expand once on failure and stay user-collapsible (pinned in Task 5 tests).

---

## File Structure

- **Modify:** `src/server/stores.mjs` — `PrefsStore.effortByKey`, `WorkspaceStore.getActiveState()` clearing `conversationId` on pin, `SessionStore` optional `conversationId` / `effortConfigId` / `effortValue`.
- **Modify:** `src/server/acp-connection.mjs` — export `extractEffortOption(configOptions)`, include `effort` in `extractSessionMeta()` and `mergeConfigOptions()`.
- **Modify:** `src/server/acp-hub.mjs` — `lastObservedConversationId` tracking, `conversationId` stamping & scoping in `createSession`/`bootstrap`/`delegatePrompt`, per-session `effort`/`configOptions` runtime + persistence + `setModel` effort sync + `session/meta` emission.
- **Modify:** `src/ui/types.ts` — `EffortOption`, `EffortConfig`, `AgentCapabilities.effort`/`configOptions`, `SessionRecord.conversationId`/`effortConfigId`/`effortValue`, `PrefsState.effortByKey`, `BootstrapPayload.activeCapabilities`.
- **Modify:** `src/ui/components/TopBar.tsx` — exported pure helpers `selectVisibleTabs` and `formatTabLabel`; single-row `role="tablist"` tab strip + `+` button + right-side compact `▾` history popover + `.ws-chip`.
- **Modify:** `src/ui/components/Composer.tsx` — Effort pill (`.ctrl-pill.effort`) + keyboard-navigable effort popover next to Model pill when `effort.options.length > 0`.
- **Modify:** `src/ui/components/Transcript.tsx` — `ToolGroupBlock` collapsible wrapper for multi-tool bursts + redesigned A1 `ThoughtRow` (controlled `live`/`expanded`/`collapsed`, auto-scroll + `↓ Follow` pill + 1 s elapsed timer).
- **Modify:** `src/ui/App.tsx` — wire `conversationId` to `TopBar`, track `configOptions`/`effort` in `agentCaps` + per-session `sessionEffortMap`, add `handleSelectEffort`.
- **Modify:** `src/ui/styles.css` — tab strip styles, `.ctrl-pill.effort`, `.tool-group-toggle`, `.thought-card`/`.thought-scroll` (hidden live scrollbar + top fade + 4 px expanded rail), and 5 px hover-reveal `.transcript` scrollbar.
- **Tests:** `test/stores.test.mjs`, `test/acp-connection.test.mjs`, `test/acp-hub.test.mjs`, `test/topbar-tabs.test.mjs` (new), `test/composer-ui.test.mjs`, `test/transcript-scroll.test.mjs`.

---

### Task 1: Store & ACP Meta Foundations (`stores.mjs`, `acp-connection.mjs`)

**Files:**
- Modify: `src/server/stores.mjs:129-202`, `src/server/stores.mjs:277-299`, `src/server/stores.mjs:499-539`
- Modify: `src/server/acp-connection.mjs:30-56`, `src/server/acp-connection.mjs:573-586`
- Test: `test/stores.test.mjs`, `test/acp-connection.test.mjs`

**Interfaces:**
- Consumes: existing `normalizeNonEmpty`, `flattenConfigSelectOptions`
- Produces:
  - `PrefsStore`: `load()` / `save(patch)` includes `effortByKey: Record<string, string>` (empty `{}` default, normalized strings, falsy/null deletes key).
  - `WorkspaceStore.getActiveState()`: returns `conversationId: pinned ? null : (hook?.conversationId || null)`.
  - `SessionStore.create(input)` & `update(sessionId, patch)`: persist optional `conversationId`, `effortConfigId`, `effortValue` (all `string | null`).
  - `extractEffortOption(configOptions)` (exported from `src/server/acp-connection.mjs`): returns `{ configId: string, name: string, currentValue: string | null, options: Array<{ id: string, name: string, description: string }> } | null`.
  - `extractSessionMeta(res)` & `mergeConfigOptions(acpSessionId, configOptions)`: include `effort` alongside `modes`, `models`, `configOptions`, `currentModeId`, `currentModelId`.

- [ ] **Step 1: Write failing tests in `test/stores.test.mjs` and `test/acp-connection.test.mjs`**

In `test/stores.test.mjs`, add tests covering:
```js
test('PrefsStore persists effortByKey and deletes cleared keys (#43)', () => {
  // save({ effortByKey: { 'opencode:deepseek': 'high', claude: 'max' } }) -> reload -> both present
  // save({ effortByKey: { 'opencode:deepseek': null } }) -> reload -> deleted, claude preserved
});

test('WorkspaceStore clears conversationId when workspace is manually pinned (#43)', () => {
  // write active-workspace.json with cwd=/repoA, conversationId='conv_1'
  // getActiveState().conversationId === 'conv_1'
  // setManualPin('/repoB') -> getActiveState().pinned === true && getActiveState().conversationId === null
  // clearManualPin() -> getActiveState().conversationId === 'conv_1'
});

test('SessionStore persists conversationId, effortConfigId, and effortValue with legacy fallback (#43)', () => {
  // create({ agentId: 'opencode', cwd: '/repo', conversationId: 'conv_1', effortConfigId: 'thought_level', effortValue: 'high' })
  // get(id) has all three fields; update(id, { effortValue: 'low' }) updates cleanly; update(id, { effortValue: null }) clears to null
  // legacy session without those fields loads cleanly without error
});
```

In `test/acp-connection.test.mjs`, add tests covering:
```js
test('extractEffortOption and extractSessionMeta parse thought_level category and id fallbacks (#43)', () => {
  // 1. category === 'thought_level' with grouped or flat options -> { configId, name, currentValue, options }
  // 2. fallback id === 'reasoning_effort' (no category) -> extracted
  // 3. fallback id === 'effort' (no category) -> extracted
  // 4. unrelated configOption -> effort === null
  // 5. mergeConfigOptions refreshes effort when setModel/setConfigOption returns updated configOptions
});
```

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/stores.test.mjs test/acp-connection.test.mjs`
Expected: FAIL on the new `#43` tests (`effortByKey` undefined, `conversationId` still returned when pinned, `extractEffortOption` missing).

- [ ] **Step 3: Implement changes in `src/server/stores.mjs` and `src/server/acp-connection.mjs`**

- In `src/server/stores.mjs`:
  - `createPrefsStore`: add `effortByKey: {}` to `defaults`, normalize and copy `effortByKey` in `load()` and `save(patch)` identically to `modelsByAgent`.
  - `createWorkspaceStore.getActiveState()`: set `conversationId: pinned ? null : (hook?.conversationId || null)`.
  - `createSessionStore.create()` & `update()`: support optional `conversationId`, `effortConfigId`, `effortValue` (normalized with `normalizeNonEmpty`, defaulting to `null` in `create` and preserving existing value when `undefined` in `update`).
- In `src/server/acp-connection.mjs`:
  - Export `extractEffortOption(configOptions = [])`: search for `c?.category === 'thought_level'`, else `['thought_level', 'reasoning_effort', 'effort'].includes(String(c?.id || '').toLowerCase())`; flatten its `options` via `flattenConfigSelectOptions`; return `null` if no matching option or no flattened options.
  - Include `effort: extractEffortOption(configOptions)` in `extractSessionMeta(res)` and preserve/update `effort` in `mergeConfigOptions(acpSessionId, configOptions)`.

- [ ] **Step 4: Run targeted tests to verify they pass**

Run: `node --test test/stores.test.mjs test/acp-connection.test.mjs`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git add src/server/stores.mjs src/server/acp-connection.mjs test/stores.test.mjs test/acp-connection.test.mjs
git commit -m "feat(server): add conversationId and effort metadata to stores and ACP meta (Refs #43)"
```

---

### Task 2: Hub Conversation Scoping & Per-Session Effort Propagation (`acp-hub.mjs`)

**Files:**
- Modify: `src/server/acp-hub.mjs:60-100`, `src/server/acp-hub.mjs:230-260`, `src/server/acp-hub.mjs:530-940`, `src/server/acp-hub.mjs:1100-1410`
- Test: `test/acp-hub.test.mjs`

**Interfaces:**
- Consumes: `PrefsStore.effortByKey`, `WorkspaceStore.getActiveState().conversationId`, `SessionStore` `conversationId`/`effortConfigId`/`effortValue`, `extractEffortOption` / `extractSessionMeta().effort` from Task 1.
- Produces:
  - `hub.bootstrap({ cwd })`: returns `{ ..., workspace, activeSession, activeCapabilities }` where `workspace.conversationId` is `null` if `cwd` overrides `workspace.cwd`, `activeSession` prefers a session matching active `conversationId` (or `null` if none exists for that non-null `conversationId`), and `activeCapabilities` reflects `activeSession`'s runtime `configOptions`/`effort` when bound.
  - `hub.probeAgent`, `hub.createSession`, `hub.openSession`, `hub.configureSession`: include `effort` and `configOptions` on returned `capabilities`.
  - `session/meta` event payload: includes `sessionId`, `agentId`, `configOptions`, `modes`, `models`, `effort`, `currentModeId`, `currentModelId`.
  - `checkWorkspaceChanged()`: emits `workspace/changed` on `conversationId` change (even when `hookCwd` is unchanged) when `!state.pinned`.
  - `configureSession({ sessionId, agentId, modelId, mode, configId, value })`: returns `{ prefs, session, capabilities }`, persists effort in `prefs.effortByKey` + `SessionRecord`, and syncs saved effort on `modelId` switch (or adopts new model default / `null`).

- [ ] **Step 1: Write failing tests in `test/acp-hub.test.mjs`**

Add tests using the existing scripted mock ACP connection helper in `test/acp-hub.test.mjs`:
```js
test('checkWorkspaceChanged and bootstrap scope sessions by conversationId and clear on cwd override (#43)', async () => {
  // 1. active-workspace.json has cwd=repo, conversationId='conv_A' -> createSession stamps conversationId='conv_A'
  // 2. active-workspace.json updates to same cwd=repo, conversationId='conv_B'
  //    -> hub.poll() emits workspace/changed with workspace.conversationId === 'conv_B'
  //    -> hub.bootstrap() returns activeSession === null (does not leak conv_A's session), while sessions still lists conv_A for history
  // 3. hub.bootstrap({ cwd: otherDir }) returns workspace.conversationId === null
  // 4. delegatePrompt() in conv_B does not reuse an idle focused session belonging to conv_A
});

test('hub extracts, applies, persists effort configOption and syncs saved effort across setModel (#43)', async () => {
  // Mock agent advertises configOptions: model (m1, m2) + thought_level (low, high) on m1, and thought_level (medium, max) on m2, and no effort on m3.
  // 1. createSession returns capabilities.effort with configId='thought_level', options=[low, high]
  // 2. configureSession({ sessionId, configId: 'thought_level', value: 'high' }) calls setConfigOption, updates session.effortValue='high', persists prefs.effortByKey['agent:m1']='high', emits session/meta with effort.currentValue='high'
  // 3. Switch model to m2 (no saved effort for m2) -> adopts m2 default ('medium'), updates session.effortValue='medium' (not stale 'high'), emits session/meta
  // 4. Configure m2 effort to 'max', then switch back to m1 -> chains setConfigOption to restore saved 'high' for m1
  // 5. Switch to m3 (no effort option) -> clears session.effortConfigId/effortValue to null, emits session/meta with effort: null
});
```

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/acp-hub.test.mjs`
Expected: FAIL on the new `#43` tests.

- [ ] **Step 3: Implement conversation scoping & effort propagation in `src/server/acp-hub.mjs`**

- Track `let lastObservedConversationId = workspaceStore.getActiveState().conversationId;` alongside `lastObservedHookCwd`.
- In `checkWorkspaceChanged()`: trigger `workspace/changed` when `!state.pinned` and `(state.hookCwd && state.hookCwd !== lastObservedHookCwd) || (state.conversationId !== lastObservedConversationId)`. Clear `focusedSessionId` if its `cwd` differs OR (`state.conversationId` is non-null and `focused.conversationId !== state.conversationId`).
- In `createSession()`: stamp `conversationId: workspaceStore.getActiveState().conversationId` (when `cwd` matches active workspace, else `null`).
- In `bootstrap({ cwd })`: compute `const overridden = effectiveCwd !== workspace.cwd;` and `const effectiveConvoId = overridden ? null : workspace.conversationId;`. When `effectiveConvoId` is non-null, filter `convoSessions = sessions.filter((s) => s.conversationId === effectiveConvoId)` for selecting `activeSession` (defaulting to `null` if none match); include `activeCapabilities` (resolved from `sessionRuntime.get(activeSession.sessionId)` merged over `agentMetaCache.get(activeSession.agentId)`).
- In `delegatePrompt()`: when reusing idle `focusedSessionId`, require `!ws.conversationId || focused.conversationId === ws.conversationId`.
- Effort wiring:
  - Add helper `resolveEffortFromMeta(meta)` and `applyDesiredEffort(conn, acpSessionId, session, agentId, modelId, currentEffort)`.
  - Save `effort` and `configOptions` in `agentMetaCache` and `sessionRuntime`.
  - In `ensureAcpSessionBound()`: after model binding, apply desired effort (`session.effortValue || prefs.effortByKey[\`${agentId}:${actualModelId}\`] || prefs.effortByKey[agentId]`) if valid in `effort.options` and differing from `effort.currentValue` (non-fatal on failure); sync `sessionStore.update(session.sessionId, { effortConfigId, effortValue })` if changed.
  - In `configureSession()`:
    - On `modelId` change: after `conn.setModel`, read latest `meta = conn.sessionMeta?.get(rt.acpSessionId)`; update `rt.configOptions` / `rt.effort`; if `meta?.effort?.options?.length`, check `prefs.effortByKey[\`${agentId}:${rt.modelId}\`]` and chain `conn.setConfigOption` if valid & different; update `SessionRecord` (`effortConfigId`, `effortValue`) to the resulting effort (or `null` if none); emit `session/meta` with `sessionId`, `agentId`, `configOptions`, `effort`, `models`, `modes`, `currentModelId`, `currentModeId`.
    - On `configId` + `value`: call `conn.setConfigOption`; read refreshed `meta`; if `configId === meta?.effort?.configId` (or `rt.effort?.configId`), update `rt.effort`, `SessionRecord` (`effortConfigId`, `effortValue: value`), and persist `prefsStore.save({ effortByKey: { [effortKey]: value } })`; emit `session/meta`; return `{ prefs, session: updatedSession, capabilities }`.
  - On `config_option_update` in `handleSessionUpdate()`: include `effort: extracted.effort` on `agentMetaCache`, `sessionRuntime.get(localSessionId)`, and the pushed `session/meta` event.

- [ ] **Step 4: Run targeted tests to verify they pass**

Run: `node --test test/acp-hub.test.mjs`
Expected: PASS (0 failures, including all existing `#33` and `#42` tests).

- [ ] **Step 5: Commit**

```bash
git add src/server/acp-hub.mjs test/acp-hub.test.mjs
git commit -m "feat(server): scope sessions by conversationId and propagate ACP effort options (Refs #43)"
```

---

### Task 3: Conversation-Scoped Tab Strip (`types.ts`, `TopBar.tsx`, `App.tsx`, `styles.css`)

**Files:**
- Modify: `src/ui/types.ts:1-126`
- Modify: `src/ui/components/TopBar.tsx:1-290`
- Modify: `src/ui/App.tsx:260-310`, `src/ui/App.tsx:690-710`
- Modify: `src/ui/styles.css:67-185`
- Create: `test/topbar-tabs.test.mjs`

**Interfaces:**
- Consumes: `workspace.conversationId`, `SessionRecord.conversationId` from Tasks 1–2.
- Produces:
  - `src/ui/types.ts`: `EffortOption`, `EffortConfig`, updated `AgentCapabilities`, `PrefsState`, `SessionRecord`, `BootstrapPayload.activeCapabilities`.
  - `src/ui/components/TopBar.tsx`: exports `selectVisibleTabs(sessions, activeSession, conversationId)` and `formatTabLabel(session, visibleTabs)`; renders `role="tablist"` with `role="tab"` buttons, `+` new-tab button, right-side compact `▾` history menu trigger (all workspace sessions sorted by `updatedAt` desc with existing two-step delete confirmation), and `.ws-chip`.

- [ ] **Step 1: Write failing tests in `test/topbar-tabs.test.mjs`**

Create `test/topbar-tabs.test.mjs` (using the same esbuild React harness pattern as `test/composer-ui.test.mjs`):
```js
test('selectVisibleTabs filters by conversationId, sorts by createdAt asc, and falls back when conversationId is null (#43)', () => {
  // 1. With conversationId='conv_1', excludes conv_2 sessions and orders by createdAt ascending (even if updatedAt order differs)
  // 2. If activeSession belongs to conv_legacy (opened from history), appends activeSession temporarily at end without mutating it
  // 3. When conversationId is null (pinned/standalone), returns all workspace sessions sorted by createdAt asc
});

test('formatTabLabel derives concise model/agent labels and disambiguates duplicates (#43)', () => {
  // 'anthropic/claude-opus-5-5' -> 'Opus' (or concise last segment); 'opencode-go/deepseek-v4.1-flash' -> 'DeepSeek'
  // Two sessions with the same short label get 'DeepSeek' / 'DeepSeek · 2'
  // Session with null modelId falls back to agent label ('Claude', 'Codex', 'OpenCode')
});

test('TopBar renders role="tablist" with tabs, busy dots, + button, and preserves history popover with 2-step delete (#43)', async () => {
  // Mount TopBar with 2 conv_1 tabs + 1 conv_2 history session + 1 busy backgroundRun
  // Assert 2 role="tab" elements (aria-selected on active), pulsing .dot.busy on running tab
  // Click inactive tab -> calls onSelectSession with its sessionId
  // Click + -> calls onNewSession
  // Click history ▾ -> popover shows all 3 workspace sessions including conv_2, with Delete -> Delete?/Cancel flow intact
});
```

- [ ] **Step 2: Run targeted test to verify it fails**

Run: `node --test test/topbar-tabs.test.mjs`
Expected: FAIL (`selectVisibleTabs` / `formatTabLabel` not exported, no `role="tablist"`).

- [ ] **Step 3: Update `types.ts`, `TopBar.tsx`, `App.tsx`, and `styles.css`**

- In `src/ui/types.ts`: add `EffortOption`, `EffortConfig`, `configOptions?: unknown[]`, `effort?: EffortConfig | null` on `AgentCapabilities`; add `effortByKey?: Record<string, string>` on `PrefsState`; add `conversationId?: string | null`, `effortConfigId?: string | null`, `effortValue?: string | null` on `SessionRecord`; add `activeCapabilities?: AgentCapabilities | null` on `BootstrapPayload`.
- In `src/ui/components/TopBar.tsx`:
  - Export `selectVisibleTabs(sessions, activeSession, conversationId)` and `formatTabLabel(session, visibleTabs)`.
  - Render single-row `.topbar`:
    - Left (`.topbar-left`): `<div className="tab-strip" role="tablist" aria-label="Conversation tabs">` containing each visible tab (`role="tab"`, `aria-selected`, status dot `.dot.busy` or `.dot.${s.agentId}`, label, `title` with full title/agent/model) followed by the `+` `.tab-add-btn`.
    - Right (`.topbar-right`): compact `▾` history trigger (`.icon-btn`, `aria-label="All workspace sessions"`, wired to `sessionsMenu` popover showing all `sessions` in `wsName` sorted by `updatedAt` desc with existing two-step delete confirm) + `.ws-chip` workspace trigger.
- In `src/ui/styles.css`: add `.tab-strip` (horizontal scroll, `scrollbar-width: none`, `::-webkit-scrollbar { display: none }`), `.tab-pill` / `.tab-pill.active`, `.tab-add-btn` matching Mockup A1 in Light & Dark themes.
- In `src/ui/App.tsx`: ensure `workspace/changed` updates `workspace` + refreshes bootstrap on `conversationId` change (verify `App.tsx:292-302` handles `conversationId` change cleanly, including setting `deferredWorkspaceCwd` or refreshing when idle).

- [ ] **Step 4: Run targeted tests and typecheck**

Run: `npx tsc --noEmit && node --test test/topbar-tabs.test.mjs test/menu-keyboard.test.mjs`
Expected: 0 tsc errors, all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/types.ts src/ui/components/TopBar.tsx src/ui/App.tsx src/ui/styles.css test/topbar-tabs.test.mjs
git commit -m "feat(ui): add conversation-scoped tab strip and compact history popover in TopBar (Refs #43)"
```

---

### Task 4: Effort Selector Pill in Composer (`App.tsx`, `Composer.tsx`, `styles.css`)

**Files:**
- Modify: `src/ui/App.tsx:65-75`, `src/ui/App.tsx:144-290`, `src/ui/App.tsx:380-515`, `src/ui/App.tsx:665-765`
- Modify: `src/ui/components/Composer.tsx:1-66`, `src/ui/components/Composer.tsx:380-465`
- Modify: `src/ui/styles.css` (near `.ctrl-pill` rules)
- Test: `test/composer-ui.test.mjs`

**Interfaces:**
- Consumes: `EffortConfig` from `src/ui/types.ts`, `acp_session_configure({ sessionId, agentId, configId, value })`, `session/meta` `effort` payload from Task 2.
- Produces:
  - `Composer` accepts optional `effort?: EffortConfig | null` and `onSelectEffort?: (configId: string, value: string) => void`.
  - `App.tsx` tracks per-session effort (`sessionEffortMap`) + `agentCaps[agentId].effort` and wires `handleSelectEffort`.

- [ ] **Step 1: Write failing tests in `test/composer-ui.test.mjs`**

Add tests to `test/composer-ui.test.mjs`:
```js
test('Composer hides Effort pill when effort is null or empty and renders popover when options exist (#43)', async () => {
  // 1. Mount with effort=null -> no .ctrl-pill.effort rendered
  // 2. Mount with effort={ configId: 'thought_level', name: 'Effort', currentValue: 'high', options: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] }
  //    -> renders .ctrl-pill.effort showing 'High' next to model pill
  //    -> click opens menu with role="menuitemradio" items; click 'Low' calls onSelectEffort('thought_level', 'low') and closes menu
  // 3. Verify existing #39 assertions (.ctrl-pill-label max-width: 150px, flex-wrap) remain intact
});
```

- [ ] **Step 2: Run targeted tests to verify failure**

Run: `node --test test/composer-ui.test.mjs`
Expected: FAIL on the new `#43` Effort pill test; existing `#38`/`#39` tests PASS.

- [ ] **Step 3: Implement Effort state in `App.tsx` and Effort pill/popover in `Composer.tsx` + `styles.css`**

- In `src/ui/App.tsx`:
  - Add `const [sessionEffortMap, setSessionEffortMap] = useState<Record<string, EffortConfig | null>>({});`.
  - Keep `configOptions` and `effort` when updating `agentCaps` in `probeAgentCaps`, `refreshBootstrap`, `applyEventBatch` (`session/meta`), `handleSelectSession`, `handleNewSession`, `handleSelectAgent`.
  - Update `sessionEffortMap[sessionId]` whenever `openSession`, `createSession`, `bootstrap` (`activeCapabilities`), `configureSession`, or `session/meta` (with `sessionId`) provides `effort` (explicitly storing `null` when a model drops effort so stale effort isn't shown from `agentCaps`).
  - Add `handleSelectEffort(configId: string, value: string)` calling `acp_session_configure({ sessionId: activeSession?.sessionId, agentId: selectedAgentId, configId, value })` and syncing `prefs`, `activeSession`, `sessionEffortMap`, and `agentCaps`.
  - Update `handleSelectModel` to also sync returned `res.capabilities?.effort` into `sessionEffortMap` and `agentCaps`.
  - Resolve `composerEffort`: if `switchingAgentId`, use `switchingCaps?.effort ?? null`; else if `activeSession && activeSession.sessionId in sessionEffortMap`, use `sessionEffortMap[activeSession.sessionId]`; else `currentCaps.effort ?? null`. Pass `effort={composerEffort}` and `onSelectEffort={handleSelectEffort}` to `Composer`.
- In `src/ui/components/Composer.tsx`:
  - Expand `openMenu` union to `'agent' | 'model' | 'effort' | 'mode' | null` and add `effortMenu = useMenuKeyboard({ open: openMenu === 'effort', onClose: closeMenu })`.
  - Render Effort popover (`aria-label={effort.name || 'Effort'}`) with `menuitemradio` buttons when `openMenu === 'effort' && effort && effort.options.length > 0`.
  - Render `.ctrl-pill.effort` directly after the Model pill when `effort && effort.options.length > 0`, displaying the active option's `name` (or `currentValue` / `effort.name`).
- In `src/ui/styles.css`: add `.ctrl-pill.effort` styling (subtle purple accent via `light-dark(...)` matching Mockup A1).

- [ ] **Step 4: Run targeted tests and typecheck**

Run: `npx tsc --noEmit && node --test test/composer-ui.test.mjs test/app-banner-switch.test.mjs`
Expected: 0 tsc errors, all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ui/App.tsx src/ui/components/Composer.tsx src/ui/styles.css test/composer-ui.test.mjs
git commit -m "feat(ui): surface native ACP effort selector pill in Composer (Refs #43)"
```

---

### Task 5: Collapsible Tool Groups, A1 Thought Streamer & Final Verification (`Transcript.tsx`, `styles.css`, `CHANGELOG.md`)

**Files:**
- Modify: `src/ui/components/Transcript.tsx:1-210`, `src/ui/components/Transcript.tsx:400-444`
- Modify: `src/ui/styles.css:565-630`, `src/ui/styles.css` (`.transcript` scrollbar rules)
- Modify: `test/transcript-scroll.test.mjs`
- Modify: `CHANGELOG.md` (separate docs commit per `AGENTS.md`)

**Interfaces:**
- Consumes: existing `TranscriptItem` (`kind: 'thought' | 'tool'`, `streaming`, `durationMs`, `status`, `text`).
- Produces:
  - `ToolGroupBlock` inside `Transcript.tsx`: collapses multi-tool bursts (`items.length > 1`) behind `.tool-group-toggle` (`aria-expanded`), auto-expands once on failure, lazy-mounts child `ToolRow`s; single-tool blocks render `<ToolRow />` directly without outer toggle.
  - Redesigned A1 `ThoughtRow` inside `Transcript.tsx`: controlled `viewMode: 'live' | 'expanded' | 'collapsed'`, auto-scrolling `.thought-scroll` pinned while live unless user scrolls up (`↓ Follow` button), hidden live scrollbar + top fade mask, 4 px translucent rail when expanded, auto-collapses from `'live'` when `streaming` ends (preserves manual `'expanded'`/`'collapsed'`), 1 s live elapsed timer while streaming.
  - Sleek 5 px hover-reveal scrollbar on `.transcript` in `styles.css`.

- [ ] **Step 1: Write failing tests in `test/transcript-scroll.test.mjs`**

Add tests covering:
```js
test('multi-tool groups start collapsed, single tools stay ungrouped, and failed groups auto-expand once (#43)', async () => {
  // 1. Render 1 tool -> no .tool-group-toggle, renders ToolRow directly
  // 2. Render 3 completed tools -> renders .tool-group-toggle with aria-expanded="false" and 0 mounted ToolRows
  // 3. Click .tool-group-toggle -> aria-expanded="true" and 3 ToolRows mount; click again -> collapses
  // 4. Render 2 running tools -> collapsed; update 2nd tool to status='failed' -> auto-expands once; user can still collapse afterward without re-opening
});

test('A1 ThoughtRow auto-scrolls while live, unpins with Follow pill on scroll-up, respects manual expand/collapse, and auto-collapses on finish (#43)', async () => {
  // 1. Render streaming thought -> viewMode='live', .thought-scroll has class 'live', auto-scrolls scrollTop = scrollHeight on text growth
  // 2. Simulate user scroll-up inside .thought-scroll -> unpins auto-scroll, renders Follow button; further deltas do not yank scrollTop; clicking Follow re-pins and scrolls to bottom
  // 3. Transition streaming true -> false while in 'live' -> collapses to 'Thought for Ns'
  // 4. Render streaming thought -> click Expand -> transition streaming true -> false -> stays 'expanded' (does not yank closed)
  // 5. Render streaming thought -> click Collapse -> send another delta -> stays 'collapsed' (never fights user)
});

test('styles.css hides live thought scrollbar with top fade, styles expanded 4px rail, and adds hover-reveal transcript scrollbar (#43)', () => {
  // Assert .thought-scroll.live has scrollbar-width: none and mask-image
  // Assert .thought-scroll.expanded has mask-image: none
  // Assert .transcript::-webkit-scrollbar exists
});
```

- [ ] **Step 2: Run targeted tests to verify they fail**

Run: `node --test test/transcript-scroll.test.mjs`
Expected: FAIL on the new `#43` tests; existing `#27`/`#17`/`#23` tests PASS.

- [ ] **Step 3: Implement `ToolGroupBlock`, A1 `ThoughtRow`, and CSS polish**

- In `src/ui/components/Transcript.tsx`:
  - Implement `ToolGroupBlock`:
    - `isOpen` defaults to `false`; `autoOpenedRef` opens once when `items.some((t) => t.status === 'failed')`.
    - Header button `.tool-group-toggle` (`type="button"`, `aria-expanded={isOpen}`) showing chevron (`▸`/`▾`), `toolGroupSummary(items)`, and right-side status indicator (`.tool-spinner` if any running, `✗` if any failed, else `✓`).
    - Render `.tool-group-list` with `<ToolRow />` items only when `isOpen`.
  - Implement A1 `ThoughtRow`:
    - State: `viewMode` (`'live' | 'expanded' | 'collapsed'`, initialized to `item.streaming ? 'live' : 'collapsed'`), `showFollow` (`boolean`), `liveSec` (1 s interval while `item.streaming`, initialized from `item.durationMs`).
    - Refs: `scrollRef`, `pinnedRef` (`true`), `programmaticRef` (`false`), `rafRef`, `prevStreamingRef`.
    - Effect on `item.streaming`: when `prevStreamingRef.current && !item.streaming`, if `viewMode === 'live'` set `viewMode('collapsed')`; reset `showFollow(false)`.
    - Effect on `item.text` / `viewMode`: when `viewMode === 'live'` and `pinnedRef.current`, schedule `requestAnimationFrame` to set `scrollTop = scrollHeight` under `programmaticRef`.
    - Handlers: `handleScroll` / `handleWheel` (`deltaY < 0`) unpin when `scrollHeight - scrollTop - clientHeight > 12` and show `↓ Follow`; `handleFollow` re-pins and jumps to bottom; `handleToggleExpand` cycles `'live' -> 'expanded' -> 'collapsed'` (or dedicated Expand/Collapse button + header toggle so users can both expand to read and collapse to hide).
- In `src/ui/styles.css`:
  - Style `.tool-group-toggle`, `.tool-group-list`, `.thought-card`, `.thought-card.streaming`, `.thought-head`, `.thought-follow-pill`, `.thought-scroll.live` (`max-height: 82px`, `scrollbar-width: none`, `::-webkit-scrollbar { display: none }`, top fade `mask-image`), `.thought-scroll.expanded` (`max-height: 220px`, `mask-image: none`, 4 px translucent scrollbar rail), and 5 px hover-reveal scrollbar on `.transcript` using `color-mix(in srgb, var(--fg) 18%, transparent)`.

- [ ] **Step 4: Run full verification suite**

Run: `npm run build && npx tsc --noEmit && npm test`
Expected:
- `dist/app.html` built cleanly and under 620 KB budget (and `< 1 MiB`)
- `tsc --noEmit` exits with 0 errors
- All tests pass (0 failures)

- [ ] **Step 5: Commit code + tests, then commit mandatory changelog update and close `#43`**

```bash
git add src/ui/components/Transcript.tsx src/ui/styles.css test/transcript-scroll.test.mjs
git commit -m "feat(ui): collapse multi-tool groups and add A1 auto-scrolling thought streamer (Fixes #43)"
```

Then update `CHANGELOG.md` under `## [Unreleased]` (`### Added` / `### Changed`) documenting `#43` and all commits, and make the mandatory separate docs commit:
```bash
git add CHANGELOG.md
git commit -m "docs: document side-pane redesign for #43 in changelog"
```

Close GitHub issue `#43` with the final code commit SHA and verification summary:
```bash
node scripts/gh-issues.mjs close 43 --commit <sha> --note "Implemented conversation-scoped tabs, native ACP thought_level effort selector, collapsible multi-tool groups, and A1 auto-scrolling thought streamer. Verified: npm run build (< 620 KB), npx tsc --noEmit (0 errors), npm test (all passing)."
```
Do **not** run `git push`.
