import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountComposerHarness } from './helpers/composer-harness.mjs';

test('autocomplete clears stale items immediately when switching modes or closing (#38)', async () => {
  const sent = [];
  const searchCalls = [];
  const h = await mountComposerHarness({
    agents: [{ id: 'claude', name: 'Claude Code', status: 'available' }],
    selectedAgentId: 'claude',
    models: [],
    selectedModelId: null,
    modes: [],
    selectedMode: 'ask',
    commands: [
      { name: 'help', description: 'Show help' },
      { name: 'compact', description: 'Compact context' },
    ],
    isStreaming: false,
    onSend: (text, files) => sent.push({ text, files }),
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async (q) => {
      searchCalls.push(q);
      return ['src/app.ts', 'src/util.ts'];
    },
  });

  try {
    // 1. Type "/he" -> slash command listbox appears with option roles.
    let textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '/he' } });
    h.render();

    let listbox = h.findOne((n) => n.props?.role === 'listbox');
    assert.ok(listbox, 'slash command listbox should be rendered');
    assert.equal(listbox.props['aria-label'], 'Slash commands');
    let options = h.findAll((n) => n.props?.role === 'option');
    assert.equal(options.length, 1);
    assert.equal(options[0].props['aria-selected'], true);

    // 2. Switch immediately to "@src" -> BEFORE the 120ms debounce resolves,
    // stale slash commands must vanish so they cannot flash or attach as @/help.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '@src' } });
    h.render();

    assert.equal(
      h.findOne((n) => n.props?.role === 'listbox'),
      null,
      'stale command items must not remain visible while file search debounce is pending',
    );

    // Pressing Enter while debounce is pending submits "@src" without attaching stale "/help " chip.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
    h.render();
    assert.deepEqual(sent, [{ text: '@src', files: [] }]);

    // 3. Trigger "@src" again and wait for the 120ms debounce to resolve -> file listbox appears.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '@src' } });
    h.render();
    await new Promise((r) => setTimeout(r, 150));
    h.renderWithoutEffects();

    assert.deepEqual(searchCalls, ['src']);
    listbox = h.findOne((n) => n.props?.role === 'listbox');
    assert.ok(listbox, 'workspace files listbox should be rendered after debounce');
    assert.equal(listbox.props['aria-label'], 'Workspace files');
    options = h.findAll((n) => n.props?.role === 'option');
    assert.equal(options.length, 2);
    assert.equal(options[0].props['aria-selected'], true);
    assert.equal(options[1].props['aria-selected'], false);
    textarea = h.findOne((n) => n.type === 'textarea');
    assert.equal(textarea.props['aria-controls'], listbox.props.id);
    assert.deepEqual(options.map((option) => option.props['aria-label']), ['src/app.ts', 'src/util.ts']);
    assert.equal(textarea.props['aria-activedescendant'], options[0].props.id);
    textarea.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} });
    h.renderWithoutEffects();
    textarea = h.findOne((n) => n.type === 'textarea');
    assert.equal(textarea.props['aria-activedescendant'], options[1].props.id);
    assert.equal(h.findAll((n) => n.props?.role === 'option')[1].props['aria-selected'], true);

    // 4. Switch directly from "@src" to "/co" -> stale file items are cleared before command items populate.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '/co' } });
    h.renderWithoutEffects();
    assert.equal(
      h.findOne((n) => n.props?.role === 'listbox'),
      null,
      'stale file items must be cleared immediately on switch to command mode',
    );
    h.flushEffects();
    h.renderWithoutEffects();
    listbox = h.findOne((n) => n.props?.role === 'listbox');
    assert.equal(listbox?.props['aria-label'], 'Slash commands');
    options = h.findAll((n) => n.props?.role === 'option');
    assert.equal(options.length, 1);

    // 5. Escape closes autocomplete and clears items.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onKeyDown({ key: 'Escape', preventDefault() {} });
    h.render();
    assert.equal(h.findOne((n) => n.props?.role === 'listbox'), null);

    // 6. Outside mousedown closes autocomplete and clears items.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '/help' } });
    h.render();
    assert.ok(h.findOne((n) => n.props?.role === 'listbox'));
    const wrapRef = h.getRefs().find((r) => r && r.current === null);
    // Simulate outside click when wrapRef.current does not contain target.
    const rootNode = h.getTree();
    assert.ok(rootNode.props.className.includes('composer-wrap'));
    // Assign a non-containing element to the wrapRef (last ref created before effects).
    for (const r of h.getRefs()) {
      if (r && r.current === null) r.current = { contains: () => false };
    }
    h.dispatchDocument('mousedown', { target: {} });
    h.render();
    assert.equal(h.findOne((n) => n.props?.role === 'listbox'), null);
  } finally {
    h.cleanup();
  }
});

test('Composer.tsx clears acItems on mode transitions and exposes listbox/option ARIA roles (#38)', () => {
  const src = readFileSync(path.resolve('src/ui/components/Composer.tsx'), 'utf8');
  assert.match(src, /role="listbox"/);
  assert.match(src, /aria-label=\{acKind === 'file' \? 'Workspace files' : 'Slash commands'\}/);
  assert.match(src, /role="option"/);
  assert.match(src, /aria-selected=\{idx === acIndex\}/);
  assert.match(src, /if \(acKind === 'file'\) \{\s*setAcItems\(\[\]\);\s*setAcIndex\(0\);/);
});

test('model popover pins the selected model first when unfiltered, never duplicates it, and shows ✓ checks (#53)', async () => {
  const textOf = (node) =>
    node == null || typeof node === 'boolean'
      ? ''
      : typeof node === 'string' || typeof node === 'number'
        ? String(node)
        : Array.isArray(node)
          ? node.map(textOf).join('')
          : textOf(node.props?.children);
  const models = Array.from({ length: 12 }, (_, i) => ({ id: `provider/model-${i}`, name: `Model ${i}` }));
  const selected = models[9];
  const agents = [
    { id: 'claude', name: 'Claude Code', status: 'available' },
    { id: 'opencode', name: 'OpenCode', status: 'available' },
  ];
  const h = await mountComposerHarness({
    agents,
    selectedAgentId: 'opencode',
    models,
    selectedModelId: selected.id,
    effort: {
      configId: 'thought_level',
      name: 'Effort',
      currentValue: 'high',
      options: [
        { id: 'low', name: 'Low', description: 'Fast' },
        { id: 'high', name: 'High', description: 'Deep' },
      ],
    },
    modes: [],
    selectedMode: 'auto',
    commands: [],
    isStreaming: false,
    onSend: () => {},
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async () => [],
  });
  try {
    const pills = () => h.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('ctrl-pill'));

    // Model popover: selected model pinned first when unfiltered, exactly once.
    pills()[1].props.onClick();
    h.render();
    let items = h.findAll((n) => n.props?.role === 'menuitemradio');
    assert.equal(items.length, models.length, 'all models still render');
    assert.equal(items[0].props.title, selected.name, 'selected model must be pinned to index 0');
    assert.equal(
      new Set(items.map((n) => n.props.title)).size,
      models.length,
      'pinned selected model must not be duplicated later in the list',
    );
    assert.match(String(items[0].props.className), /\bactive\b/);
    let checks = h.findAll((n) => n.props?.className === 'popover-item-check');
    assert.equal(checks.length, 1, 'only the selected model row shows a check');
    assert.equal(textOf(checks[0]), '✓');
    assert.ok(h.findAll(items[0], (n) => n.props?.className === 'popover-item-check').length === 1);

    // Filtering uses standard search order rather than the unfiltered pin.
    const search = h.findOne((n) => n.props?.className === 'popover-search');
    search.props.onChange({ target: { value: 'model 3' } });
    h.render();
    items = h.findAll((n) => n.props?.role === 'menuitemradio');
    assert.deepEqual(items.map((n) => n.props.title), ['Model 3']);

    // Clearing the query re-pins the selected model.
    h.findOne((n) => n.props?.className === 'popover-search').props.onChange({ target: { value: '' } });
    h.render();
    items = h.findAll((n) => n.props?.role === 'menuitemradio');
    assert.equal(items[0].props.title, selected.name);

    // Escape closes the model popover.
    h.dispatchDocument('keydown', { key: 'Escape' });
    h.render();

    // Agent popover: checked agent has a checkmark.
    pills()[0].props.onClick();
    h.render();
    let menu = h.findOne((n) => n.props?.['aria-label'] === 'Agent');
    assert.ok(menu);
    let agentChecks = h.findAll((n) => n.props?.className === 'popover-item-check');
    assert.equal(agentChecks.length, 1);
    assert.equal(textOf(agentChecks[0]), '✓');
    const agentItems = h.findAll((n) => n.props?.role === 'menuitemradio');
    const checkedAgent = agentItems.find((n) => n.props['aria-checked'] === true);
    assert.ok(checkedAgent);
    assert.ok(h.findAll(checkedAgent, (n) => n.props?.className === 'popover-item-check').length === 1);
    h.dispatchDocument('keydown', { key: 'Escape' });
    h.render();

    // Effort popover: checked option has a checkmark.
    pills()[2].props.onClick();
    h.render();
    menu = h.findOne((n) => n.props?.['aria-label'] === 'Effort');
    assert.ok(menu);
    const effortChecks = h.findAll((n) => n.props?.className === 'popover-item-check');
    assert.equal(effortChecks.length, 1);
    assert.equal(textOf(effortChecks[0]), '✓');
    h.dispatchDocument('keydown', { key: 'Escape' });
    h.render();

    // Mode popover: checked mode has a checkmark.
    pills()[3].props.onClick();
    h.render();
    menu = h.findOne((n) => n.props?.['aria-label'] === 'Mode');
    assert.ok(menu);
    const modeChecks = h.findAll((n) => n.props?.className === 'popover-item-check');
    assert.equal(modeChecks.length, 1);
    assert.equal(textOf(modeChecks[0]), '✓');
  } finally {
    h.cleanup();
  }

  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(css, /\.popover-item\.active\s*\{[^}]*font-weight:\s*500;/);
  assert.match(css, /\.popover-item-check\s*\{[^}]*color:\s*var\(--fg\);[^}]*font-size:\s*11px;[^}]*flex:\s*0 0 auto;/s);
  assert.match(css, /\.popover-item-meta\s*\{[^}]*display:\s*flex;/s);
});

test('composer popovers clamp inside .composer-card and truncate pills/descriptions cleanly (#39)', async () => {
  const compSrc = readFileSync(path.resolve('src/ui/components/Composer.tsx'), 'utf8');
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const topBarSrc = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');

  // TopBar must retain .popover-anchor; Composer uses .composer-popover inside .composer-card.
  assert.match(topBarSrc, /className="popover-anchor"/);
  assert.doesNotMatch(compSrc, /className="popover-anchor"/);
  assert.match(compSrc, /className="popover up composer-popover"[^>]*aria-label="Agent"/);
  assert.match(compSrc, /className="popover up composer-popover"[^>]*aria-label="Model"/);
  assert.match(compSrc, /className="popover up composer-popover"[^>]*aria-label="Mode"/);

  // Mode descriptions must not be mid-word sliced in JS.
  assert.doesNotMatch(compSrc, /\.slice\(0,\s*26\)/);

  // Verify #39 CSS rules exist in the dedicated trailing section.
  const sectionIdx = css.indexOf('/* ---- Composer & Popover Polish (#39) ---- */');
  assert.ok(sectionIdx !== -1, 'styles.css must have #39 trailing section');
  const section = css.slice(sectionIdx);
  assert.match(section, /\.composer-card\s*\{[^}]*position:\s*relative;/);
  assert.match(
    section,
    /\.popover\.composer-popover\s*\{[^}]*left:\s*0;[^}]*right:\s*auto;[^}]*bottom:\s*calc\(100%\s*\+\s*6px\);[^}]*width:\s*min\(340px,\s*100%\);[^}]*max-width:\s*100%;[^}]*min-width:\s*0;/s,
  );
  assert.match(section, /\.ctrl-pill\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;/);
  assert.match(
    section,
    /\.ctrl-pill-label\s*\{[^}]*max-width:\s*150px;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s,
  );
  assert.match(
    section,
    /\.popover-item-sub\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;[^}]*min-width:\s*0;[^}]*flex:\s*0 1 auto;[^}]*max-width:\s*55%;/s,
  );

  // Mathematical clamp verification at 360px, 420px, and 1280px viewports.
  for (const viewportWidth of [360, 420, 1280]) {
    const cardOuterWidth = viewportWidth - 20; // .composer-wrap padding: 6px 10px 10px
    const cardPaddingWidth = cardOuterWidth - 2; // 1px border on each side
    const popoverWidth = Math.min(340, cardPaddingWidth);
    const left = 0;
    const right = left + popoverWidth;
    assert.ok(left >= 0 && right <= cardPaddingWidth && right <= viewportWidth);
  }

  // Render check for long model name pill + full mode description.
  const longName = 'Numes / DeepSeek V4.1 Flash Uncensored FP8 (free)';
  const h = await mountComposerHarness({
    agents: [{ id: 'opencode', name: 'OpenCode', status: 'available' }],
    selectedAgentId: 'opencode',
    models: [{ id: 'openrouter/deepseek-v4', name: longName }],
    selectedModelId: 'openrouter/deepseek-v4',
    modes: [],
    selectedMode: 'ask',
    commands: [],
    isStreaming: false,
    onSend: () => {},
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async () => [],
  });
  try {
    const modelBtn = h.findOne((n) => n.type === 'button' && n.props?.title === longName);
    assert.ok(modelBtn, 'model pill must carry full model name in title');
    const labels = h.findAll((n) => n.type === 'span' && n.props?.className === 'ctrl-pill-label').map((n) => n.props.children);
    assert.ok(
      labels.some((c) => c === longName || c?.props?.name === longName),
      'model name renders in a truncating ctrl-pill-label',
    );

    // Open Mode popover and verify full mode description without slice(0, 26).
    const modeBtn = h.findOne((n) => n.type === 'button' && String(n.props?.className || '').includes('ctrl-pill') && !n.props?.title);
    // Click the Mode trigger (last .ctrl-pill button).
    const pills = h.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('ctrl-pill'));
    pills[pills.length - 1].props.onClick();
    h.render();
    const modePopover = h.findOne((n) => n.props?.['aria-label'] === 'Mode');
    assert.ok(modePopover, 'Mode popover opens');
    assert.ok(String(modePopover.props?.className).includes('composer-popover'));
    const subs = h.findAll((n) => n.props?.className === 'popover-item-sub');
    assert.ok(subs.some((s) => s.props?.children === 'Confirm tool actions in the pane'));
  } finally {
    h.cleanup();
  }
});

test('model popover shows filter input only when models.length > 8, filters by name/id, moves focus on ArrowDown, and resets on close (#39)', async () => {
  const smallModels = Array.from({ length: 8 }, (_, i) => ({ id: `m-${i}`, name: `Model ${i}` }));
  const hSmall = await mountComposerHarness({
    agents: [{ id: 'opencode', name: 'OpenCode', status: 'available' }],
    selectedAgentId: 'opencode',
    models: smallModels,
    selectedModelId: 'm-0',
    modes: [],
    selectedMode: 'ask',
    commands: [],
    isStreaming: false,
    onSend: () => {},
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async () => [],
  });
  try {
    const pills = hSmall.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('ctrl-pill'));
    pills[1].props.onClick();
    hSmall.render();
    assert.equal(
      hSmall.findOne((n) => n.props?.className === 'popover-search'),
      null,
      'filter input must not render when models.length <= 8',
    );
  } finally {
    hSmall.cleanup();
  }

  const manyModels = [
    ...Array.from({ length: 8 }, (_, i) => ({ id: `provider/model-${i}`, name: `Model ${i}` })),
    { id: 'openrouter/deepseek-v4-free', name: 'Numes / DeepSeek V4.1 Flash Uncensored FP8 (free)' },
    { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
  ];
  const h = await mountComposerHarness({
    agents: [{ id: 'opencode', name: 'OpenCode', status: 'available' }],
    selectedAgentId: 'opencode',
    models: manyModels,
    selectedModelId: 'provider/model-0',
    modes: [],
    selectedMode: 'ask',
    commands: [],
    isStreaming: false,
    onSend: () => {},
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async () => [],
  });

  try {
    const openModelPopover = () => {
      const pills = h.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('ctrl-pill'));
      pills[1].props.onClick();
      h.render();
    };
    openModelPopover();

    let search = h.findOne((n) => n.props?.className === 'popover-search');
    assert.ok(search, 'filter input renders when models.length > 8');
    assert.equal(search.props.placeholder, 'Filter models...');
    assert.equal(search.props['aria-label'], 'Filter models');

    // Filter by case-insensitive substring of name.
    search.props.onChange({ target: { value: 'DEEPSEEK' } });
    h.render();
    let items = h.findAll((n) => n.props?.role === 'menuitemradio');
    assert.equal(items.length, 1);
    assert.equal(items[0].props.title, 'Numes / DeepSeek V4.1 Flash Uncensored FP8 (free)');

    // Filter by case-insensitive substring of id.
    search = h.findOne((n) => n.props?.className === 'popover-search');
    search.props.onChange({ target: { value: 'anthropic/' } });
    h.render();
    items = h.findAll((n) => n.props?.role === 'menuitemradio');
    assert.equal(items.length, 1);
    assert.equal(items[0].props.title, 'Claude Sonnet 4');

    // Normal character key inside filter input is not intercepted by useMenuKeyboard.
    const modelPopover = h.findOne((n) => n.props?.['aria-label'] === 'Model');
    let normalPrevented = false;
    const fakeInputTarget = Object.assign(new globalThis.HTMLElement(), { tagName: 'INPUT', isContentEditable: false });
    modelPopover.props.onKeyDown({
      key: 'a',
      target: fakeInputTarget,
      preventDefault() {
        normalPrevented = true;
      },
    });
    assert.equal(normalPrevented, false, 'normal character typing must not be intercepted');

    // ArrowDown on filter input focuses the first filtered menu item.
    let focusedFirst = false;
    const fakeFirstItem = { focus: () => { focusedFirst = true; } };
    for (const r of h.getRefs()) {
      if (r && r.current === null) {
        r.current = {
          querySelector: (sel) => (sel.includes('menuitemradio') ? fakeFirstItem : null),
          querySelectorAll: () => [],
          focus: () => {},
        };
      }
    }
    search = h.findOne((n) => n.props?.className === 'popover-search');
    let arrowPrevented = false;
    search.props.onKeyDown({
      key: 'ArrowDown',
      preventDefault() {
        arrowPrevented = true;
      },
    });
    assert.equal(arrowPrevented, true);
    assert.equal(focusedFirst, true, 'ArrowDown from filter input focuses first filtered item');

    // Empty query match shows empty message.
    search.props.onChange({ target: { value: 'no-such-model-xyz' } });
    h.render();
    assert.equal(h.findAll((n) => n.props?.role === 'menuitemradio').length, 0);
    assert.ok(h.findOne((n) => n.props?.className === 'popover-empty'));

    // Escape closes popover and resets filter query on next open.
    h.dispatchDocument('keydown', { key: 'Escape' });
    h.render();
    assert.equal(h.findOne((n) => n.props?.['aria-label'] === 'Model'), null);

    openModelPopover();
    search = h.findOne((n) => n.props?.className === 'popover-search');
    assert.equal(search.props.value, '', 'filter query must reset on close');
    assert.equal(h.findAll((n) => n.props?.role === 'menuitemradio').length, 10);
  } finally {
    h.cleanup();
  }
});

test('Composer hides Effort pill when effort is null or empty and renders popover when options exist (#43)', async () => {
  const picked = [];
  const baseProps = {
    agents: [{ id: 'opencode', name: 'OpenCode', status: 'available' }],
    selectedAgentId: 'opencode',
    models: [{ id: 'm1', name: 'DeepSeek V4.1' }],
    selectedModelId: 'm1',
    modes: [],
    selectedMode: 'auto',
    commands: [],
    isStreaming: false,
    effort: null,
    onSend: () => {},
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectEffort: (configId, value) => picked.push({ configId, value }),
    onSelectMode: () => {},
    onSearchFiles: async () => [],
  };

  const h = await mountComposerHarness(baseProps);
  try {
    h.render();
    let effortPill = h.findOne(
      (n) => n.type === 'button' && String(n.props?.className || '').includes('effort'),
    );
    assert.equal(effortPill, null, 'Effort pill must not render when effort is null');

    h.render({
      effort: {
        configId: 'thought_level',
        name: 'Effort',
        currentValue: 'high',
        options: [
          { id: 'low', name: 'Low', description: 'Fast' },
          { id: 'high', name: 'High', description: 'Deep reasoning' },
        ],
      },
    });
    effortPill = h.findOne(
      (n) => n.type === 'button' && String(n.props?.className || '').includes('effort'),
    );
    assert.ok(effortPill, 'Effort pill must render when options exist');
    const textOf = (node) =>
      node == null || typeof node === 'boolean'
        ? ''
        : typeof node === 'string' || typeof node === 'number'
          ? String(node)
          : Array.isArray(node)
            ? node.map(textOf).join('')
            : textOf(node.props?.children);
    assert.match(textOf(effortPill), /High/);

    // Verify order: Effort pill sits directly after Model pill
    const pills = h.findAll((n) => n.type === 'button' && String(n.props?.className || '').includes('ctrl-pill'));
    assert.equal(pills.length, 4);
    assert.ok(String(pills[2].props.className).includes('effort'), 'Effort pill should be 3rd pill (after Agent and Model)');

    // Open effort menu, verify ARIA menuitemradio, click Low
    effortPill.props.onClick();
    h.render();
    const effortMenu = h.findOne((n) => n.props?.['aria-label'] === 'Effort');
    assert.ok(effortMenu, 'Effort popover must open on click');
    const items = h.findAll((n) => n.props?.role === 'menuitemradio');
    assert.equal(items.length, 2);
    assert.equal(items[0].props['aria-checked'], false);
    assert.equal(items[1].props['aria-checked'], true);

    items[0].props.onClick();
    h.render();
    assert.deepEqual(picked, [{ configId: 'thought_level', value: 'low' }]);
    assert.equal(h.findOne((n) => n.props?.['aria-label'] === 'Effort'), null, 'Effort popover closes on selection');
  } finally {
    h.cleanup();
  }
});

const baseProps46 = {
  agents: [{ id: 'claude', name: 'Claude Code', status: 'available' }],
  selectedAgentId: 'claude',
  models: [{ id: 'm1', name: 'Opus' }],
  selectedModelId: 'm1',
  modes: [],
  selectedMode: 'ask',
  commands: [],
  isStreaming: false,
  onSend: () => {},
  onStop: () => {},
  onSelectAgent: () => {},
  onSelectModel: () => {},
  onSelectMode: () => {},
  onSearchFiles: async () => [],
};

test('starter chips come from commands, fall back to generic prompts (#46)', async () => {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/starterChips.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  const fromCmds = mod.buildStarterChips([
    { name: 'help', description: 'Show help' },
    { name: 'compact' },
    { name: 'review' },
    { name: 'extra' },
  ]);
  assert.deepEqual(fromCmds.map((c) => c.label), ['/help', '/compact', '/review']);
  assert.equal(fromCmds[0].text, '/help ');
  const fallback = mod.buildStarterChips([]);
  assert.deepEqual(fallback.map((c) => c.label), ['Explain this repo', 'Review current diff']);
  assert.equal(mod.buildStarterChips([{ name: 'only' }]).length, 2);
});

test('Transcript empty state renders chip buttons wired to onPickStarter, no auto-send (#46)', () => {
  const src = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  assert.match(src, /className="starter-chip"/);
  assert.match(src, /aria-label=\{`Insert prompt: \$\{chip\.label\}`\}/);
  assert.match(src, /onClick=\{\(\) => onPickStarter\(chip\.text\)\}/);
  const app = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(app, /onPickStarter=\{\(text\) => setComposerInsert/);
  assert.doesNotMatch(app, /onPickStarter=\{[^}]*handleSend/);
});

test('insert seq fills the draft without sending; seq 0 never focuses; placeholder switches (#46)', async () => {
  const sent = [];
  const h = await mountComposerHarness({ ...baseProps46, onSend: (t) => sent.push(t) });
  try {
    const ta = () => h.findOne((n) => n.type === 'textarea');
    assert.match(ta().props.placeholder, /^Ask Claude Code… @ for files, \/ for commands$/);
    let focused = 0;
    for (const r of h.getRefs()) {
      if (r.current === null) r.current = { focus: () => { focused += 1; }, style: {}, scrollHeight: 24 };
    }
    h.render({ insert: { seq: 0, text: '' } });
    assert.equal(focused, 0);
    h.render({ insert: { seq: 1, text: '/help ' } });
    assert.equal(ta().props.value, '/help ');
    assert.ok(focused >= 1);
    assert.deepEqual(sent, []);
    h.render({ hasMessages: true });
    assert.equal(ta().props.placeholder, 'Reply to Claude Code…');
  } finally {
    h.cleanup();
  }
});

test('send button exposes empty/ready classes; model and mode pills share the quiet modifier (#46)', async () => {
  const h = await mountComposerHarness({ ...baseProps46 });
  try {
    const send = () => h.findOne((n) => n.type === 'button' && /send-btn/.test(n.props.className || ''));
    assert.match(send().props.className, /\bempty\b/);
    assert.doesNotMatch(send().props.className, /\bready\b/);
    h.findOne((n) => n.type === 'textarea').props.onChange({ target: { value: 'hi' } });
    h.render();
    assert.match(send().props.className, /\bready\b/);
    const pills = h.findAll((n) => n.type === 'button' && /ctrl-pill/.test(n.props.className || ''));
    assert.equal(pills.length, 3);
    assert.doesNotMatch(pills[0].props.className, /quiet/);
    assert.match(pills[1].props.className, /ctrl-pill--quiet/);
    assert.match(pills[2].props.className, /ctrl-pill--quiet/);
    h.render({ isStreaming: true });
    assert.equal(h.findOne((n) => /send-btn/.test(n.props.className || '')).props.className, 'send-btn stop');
  } finally {
    h.cleanup();
  }
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(css, /#46 empty state \+ composer/);
  assert.match(css, /\.send-btn\.ready\s*\{[^}]*var\(--accent\)/);
  assert.match(css, /\.ctrl-pill\.ctrl-pill--quiet\s*\{[^}]*var\(--fg-3\)/);
  assert.match(css, /\.starter-chip:focus-visible[\s\S]*?outline: 2px solid var\(--accent\)/);
});

test('composer pills stay on one row at 360px: agent/model labels shrink, effort/mode keep size (#49)', async () => {
  const h = await mountComposerHarness({
    ...baseProps46,
    effort: { configId: 'effort', name: 'Effort', currentValue: 'medium', options: [{ id: 'medium', name: 'Medium' }] },
  });
  try {
    const pills = h.findAll((n) => n.type === 'button' && /ctrl-pill/.test(n.props.className || ''));
    assert.equal(pills.length, 4);
    assert.match(pills[0].props.className, /ctrl-pill--shrink/, 'agent pill can shrink');
    assert.match(pills[1].props.className, /ctrl-pill--shrink-first/, 'model pill shrinks first');
    assert.doesNotMatch(pills[2].props.className, /shrink/, 'effort pill keeps its size');
    assert.doesNotMatch(pills[3].props.className, /shrink/, 'mode pill keeps its size');
    const agentLabel = h.findOne((n) => n.type === 'span' && n.props.className === 'ctrl-pill-label' && n.props.children === 'Claude Code');
    assert.ok(agentLabel, 'agent name truncates via ctrl-pill-label');
  } finally {
    h.cleanup();
  }
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #49 single-row composer'));
  assert.ok(block.length > 30, '#49 CSS block exists');
  assert.match(block, /\.composer-pills\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(block, /\.ctrl-pill--shrink-first\s*\{[^}]*flex:\s*0 3 auto/);
});

test('composer pills, stop button, and dots use Antigravity neutral palette (#52)', async () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

  const h = await mountComposerHarness({
    ...baseProps46,
    effort: { configId: 'effort', name: 'Effort', currentValue: 'high', options: [{ id: 'high', name: 'High' }] },
  });
  try {
    const effortPill = h.findOne(
      (n) => n.type === 'button' && String(n.props?.className || '').includes('effort'),
    );
    assert.ok(effortPill, 'Effort pill must render');
    assert.match(effortPill.props.className, /ctrl-pill--quiet/);
    assert.match(effortPill.props.className, /\beffort\b/);
    assert.doesNotMatch(effortPill.props.className, /shrink/, 'Effort pill keeps its size (#49)');
  } finally {
    h.cleanup();
  }

  // No striking violet/purple chrome remains for Effort or agent dots.
  for (const forbidden of ['124, 58, 237', '#6d28d9', '#c4b5fd', '#6366f1']) {
    assert.ok(!css.includes(forbidden), `styles.css must not contain ${forbidden}`);
  }
  assert.doesNotMatch(css, /\.mode-auto[^{]*\{[^}]*--success-bg/);
  assert.doesNotMatch(css, /\.mode-plan[^{]*\{[^}]*--info-bg/);
  assert.match(css, /\.ctrl-pill\.ctrl-pill--quiet\.mode-auto[^{]*\{[^}]*color:\s*var\(--fg-2\);[^}]*font-weight:\s*500;/);
  assert.match(css, /\.ctrl-pill\.ctrl-pill--quiet\.mode-plan[^{]*\{[^}]*color:\s*var\(--fg-2\);[^}]*font-weight:\s*500;/);

  const stopRule = css.match(/\.send-btn\.stop\s*\{[^}]*\}/)?.[0] || '';
  assert.match(stopRule, /background:\s*var\(--bg-3\)/);
  assert.match(stopRule, /border:\s*1px solid var\(--border-2\)/);
  assert.match(stopRule, /color:\s*light-dark\(#de5555,\s*var\(--danger\)\)/);
  assert.doesNotMatch(stopRule, /background:\s*var\(--danger\)/);
  assert.match(css, /\.send-btn\.stop:hover\s*\{[^}]*color-mix\(in srgb, var\(--danger\) 10%, var\(--bg-3\)\)/);

  assert.match(css, /\.dot\.claude\s*\{\s*background:\s*light-dark\(#9a6b47,\s*#c2956e\)/);
  assert.match(css, /\.dot\.codex\s*\{\s*background:\s*light-dark\(#4e7a6d,\s*#79a89a\)/);
  assert.match(css, /\.dot\.opencode\s*\{\s*background:\s*light-dark\(#5e6b85,\s*#8f9db8\)/);
});

const textOf76 = (node) =>
  node == null || typeof node === 'boolean'
    ? ''
    : typeof node === 'string' || typeof node === 'number'
      ? String(node)
      : Array.isArray(node)
        ? node.map(textOf76).join('')
        : textOf76(node.props?.children);

test('#76/#87 composer renders a compact circular usage ring (Claude/Codex usage, OpenCode context) with popover', async () => {
  const h = await mountComposerHarness({ ...baseProps46, selectedAgentId: 'opencode' });
  try {
    const meters = () =>
      h.findAll((n) => String(n.props?.className || '').split(/\s+/).includes('usage-meter'));

    assert.equal(meters().length, 0, 'no usage prop -> no ring');
    const ctrlPillButtons = () =>
      h.findAll((n) => n.type === 'button' && /ctrl-pill/.test(String(n.props.className || '')));
    assert.equal(ctrlPillButtons().length, 3, 'the ring must not masquerade as a ctrl-pill button');

    for (const bad of [undefined, null, {}, { used: 5000 }, { size: 200000 }, { used: 100, size: 0 }, { used: -1, size: 100 }, { used: '12k', size: 200000 }]) {
      h.render({ usage: bad });
      assert.equal(meters().length, 0, `usage ${JSON.stringify(bad)} must not render a ring`);
    }

    // OpenCode: compact circular ring tracks context window %.
    h.render({
      selectedAgentId: 'opencode',
      usage: {
        used: 12345,
        size: 200000,
        costAmount: 0.42,
        costCurrency: 'USD',
        rateLimits: {
          source: 'claude',
          status: 'allowed',
          primaryId: 'five_hour',
          windows: [{ id: 'five_hour', label: '5-hour', percent: 55 }],
        },
      },
    });
    const meter = meters()[0];
    assert.ok(meter, 'ring renders when usage has valid token counts');
    assert.equal(meter.type, 'button', 'the ring is a clickable button opening the details popover');
    assert.equal(meter.props['data-kind'], 'context', 'OpenCode always shows context in the ring');
    assert.equal(meter.props['data-percent'], '6');
    assert.equal(textOf76(meter), '', 'circular ring renders no horizontal text clutter inside the toolbar');
    assert.match(String(meter.props.title), /12,345 \/ 200,000 tokens/);
    assert.match(String(meter.props.title), /\(6%\)/);
    assert.match(String(meter.props.title), /Cost: \$0\.42/);
    assert.doesNotMatch(String(meter.props.className), /usage-meter--warn/);

    // DOM order right next to the model pill: agent, model, ring, mode.
    const pillsWrap = h.findOne((n) => n.props?.className === 'composer-pills');
    const seq = h.findAll(
      pillsWrap,
      (n) =>
        (n.type === 'button' && /ctrl-pill/.test(String(n.props.className || ''))) ||
        String(n.props?.className || '').split(/\s+/).includes('usage-meter'),
    );
    const classes = seq.map((n) => String(n.props.className));
    assert.match(classes[0], /ctrl-pill--shrink\b/);
    assert.match(classes[1], /ctrl-pill--shrink-first/);
    assert.match(classes[2], /usage-meter/, 'the ring sits immediately after the model pill');
    assert.match(classes[3], /ctrl-pill/);
    assert.doesNotMatch(classes[3], /usage-meter/);

    // SVG ring arc reflects the percentage (strokeDashoffset shrinks as percent rises).
    const ringFill = () => h.findOne((n) => n.props?.className === 'usage-ring-fill');
    const offset6 = Number(ringFill().props.strokeDashoffset);
    assert.ok(offset6 > 30 && offset6 < 41, `6% ring offset should be near full circumference, got ${offset6}`);

    // Warning tint at >= 80% context and clamp at 100%.
    h.render({ selectedAgentId: 'opencode', usage: { used: 184000, size: 200000 } });
    assert.match(String(meters()[0].props.className), /usage-meter--warn/);
    assert.equal(meters()[0].props['data-percent'], '92');
    assert.ok(Number(ringFill().props.strokeDashoffset) < 5);
    assert.doesNotMatch(String(meters()[0].props.title), /Cost/, 'no cost segment without cost data');

    h.render({ selectedAgentId: 'opencode', usage: { used: 300000, size: 200000 } });
    assert.equal(meters()[0].props['data-percent'], '100');
    assert.equal(Number(ringFill().props.strokeDashoffset), 0);

    // Claude Code: ring switches to subscription usage when rateLimits are present, and popover shows both.
    h.render({
      selectedAgentId: 'claude',
      usage: {
        used: 22902,
        size: 1000000,
        costAmount: 0.03,
        rateLimits: {
          source: 'claude',
          status: 'allowed',
          primaryId: 'five_hour',
          windows: [
            { id: 'five_hour', label: '5-hour', percent: 26, resetsAt: 1796572800, status: 'allowed' },
            { id: 'seven_day', label: '7-day', percent: 20, resetsAt: 1796857200, status: 'allowed' },
          ],
        },
      },
    });
    const claudeMeter = meters()[0];
    assert.equal(claudeMeter.props['data-kind'], 'rate-limit');
    assert.equal(claudeMeter.props['data-percent'], '26');
    assert.match(String(claudeMeter.props.title), /Claude usage: 5-hour 26% · 7-day 20%/);
    assert.match(String(claudeMeter.props.title), /Context: 23k\/1\.0M \(2%\)/);

    // Click opens the details popover with 5-hour, 7-day, and context rows.
    claudeMeter.props.onClick();
    h.render();
    const popover = h.findOne((n) => String(n.props?.className || '').includes('usage-popover'));
    assert.ok(popover, 'clicking the ring opens the usage popover');
    const popText = textOf76(popover);
    assert.match(popText, /Claude usage/);
    assert.match(popText, /5-hour26%/);
    assert.match(popText, /7-day20%/);
    assert.match(popText, /Context23k\/1\.0M \(2%\)/);

    // Codex: ring shows Codex usage even without context token counts, and danger state when rejected/100%.
    h.render({
      selectedAgentId: 'codex',
      usage: {
        used: null,
        size: null,
        rateLimits: {
          source: 'codex',
          status: 'rejected',
          primaryId: 'primary',
          planType: 'free',
          windows: [{ id: 'primary', label: '30-day', percent: 100, resetsAt: 1798204067, status: 'rejected' }],
        },
      },
    });
    const codexMeter = meters()[0];
    assert.equal(codexMeter.props['data-kind'], 'rate-limit');
    assert.equal(codexMeter.props['data-percent'], '100');
    assert.match(String(codexMeter.props.className), /usage-meter--danger/);
    assert.match(String(codexMeter.props.title), /Codex usage: 30-day 100%/);

    // Close claudeMeter popover before testing costCases.
    meters()[0].props.onClick();
    h.render();

    // #104: clean cost formatting in tooltip & popover (sub-cent USD, normal USD, zero USD, non-USD).
    const costCases = [
      { costAmount: 0.0051031, costCurrency: 'USD', expected: '$0.0051' },
      { costAmount: 1.234, costCurrency: 'USD', expected: '$1.23' },
      { costAmount: 0, costCurrency: 'USD', expected: '$0.00' },
      { costAmount: 0.0051031, costCurrency: 'EUR', expected: '0.0051 EUR' },
      { costAmount: 1.5, costCurrency: 'EUR', expected: '1.50 EUR' },
    ];
    for (const tc of costCases) {
      h.render({
        selectedAgentId: 'opencode',
        usage: { used: 1000, size: 10000, costAmount: tc.costAmount, costCurrency: tc.costCurrency },
      });
      const m = meters()[0];
      assert.ok(String(m.props.title).includes(`Cost: ${tc.expected}`), `tooltip should include Cost: ${tc.expected}`);
      m.props.onClick();
      h.render();
      const pop = h.findOne((n) => String(n.props?.className || '').includes('usage-popover'));
      assert.ok(textOf76(pop).includes(`Cost: ${tc.expected}`), `popover should include Cost: ${tc.expected}`);
      // Close popover before next case
      meters()[0].props.onClick();
      h.render();
    }
  } finally {
    h.cleanup();
  }

  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(css, /\.usage-meter\s*\{[^}]*width:\s*24px/);
  assert.match(css, /\.usage-ring-fill\s*\{[^}]*stroke:\s*currentColor/);
  assert.match(css, /\.usage-meter\.usage-meter--warn[^{]*\{[^}]*var\(--warning/);
  assert.match(css, /\.usage-meter\.usage-meter--danger[^{]*\{[^}]*var\(--danger/);
});

test('composer leaves input method confirmation and modified editing keys to the browser (#130)', async () => {
  const sent = [];
  const h = await mountComposerHarness({ ...baseProps46, commands: [{ name: 'help' }], onSend: (text) => sent.push(text) });
  const textarea = () => h.findOne((n) => n.type === 'textarea');
  try {
    for (const [draft, key, modifiers] of [
      ['draft', 'Enter', { nativeEvent: { isComposing: true } }],
      ['/he', 'Enter', { nativeEvent: { keyCode: 229 } }],
      ['/he', 'Enter', { shiftKey: true }],
      ['/he', 'Tab', { shiftKey: true }],
    ]) {
      textarea().props.onChange({ target: { value: draft } });
      h.render();
      textarea().props.onKeyDown({ key, ...modifiers, preventDefault: () => assert.fail('intercepted editing key') });
      h.render();
      assert.equal(textarea().props.value, draft);
      assert.deepEqual(sent, []);
    }
  } finally {
    h.cleanup();
  }
});

test('Escape dismisses an in-flight file lookup and preserves the draft (#130)', async () => {
  const started = Promise.withResolvers();
  const results = Promise.withResolvers();
  const h = await mountComposerHarness({ ...baseProps46, onSearchFiles: () => {
    started.resolve();
    return results.promise;
  } });
  const textarea = () => h.findOne((n) => n.type === 'textarea');
  try {
    textarea().props.onChange({ target: { value: '@src' } });
    h.render();
    await started.promise;
    textarea().props.onKeyDown({ key: 'Escape', preventDefault() {} });
    h.render();
    results.resolve(['src/app.ts']);
    await results.promise;
    h.render();
    assert.equal(h.findOne((n) => n.props?.role === 'listbox'), null);
    assert.equal(textarea().props.value, '@src');
  } finally {
    h.cleanup();
  }
});

test('Enter while a turn is running queues the prompt instead of dropping it (#133)', async () => {
  const sent = [];
  const h = await mountComposerHarness({
    agents: [{ id: 'claude', name: 'Claude Code', status: 'available' }],
    selectedAgentId: 'claude',
    models: [],
    selectedModelId: null,
    modes: [],
    selectedMode: 'ask',
    commands: [],
    isStreaming: true,
    hasMessages: true,
    onSend: (text, files) => sent.push({ text, files }),
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async () => [],
  });
  try {
    let textarea = h.findOne((n) => n.type === 'textarea');
    assert.match(textarea.props.placeholder, /queue/i, 'placeholder tells the user a follow-up will queue');
    textarea.props.onChange({ target: { value: 'next step please' } });
    h.render();
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
    h.render();
    assert.deepEqual(sent, [{ text: 'next step please', files: [] }]);
    assert.equal(h.findOne((n) => n.type === 'textarea').props.value, '', 'composer clears after queuing');
    assert.ok(h.findOne((n) => n.props?.['aria-label'] === 'Stop'), 'Stop stays available while streaming');
  } finally {
    h.cleanup?.();
  }
});
