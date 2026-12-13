#!/usr/bin/env node
// #80: Playwright E2E for the dogfood UI host (scripts/dogfood-ui.mjs --mock).
//
// Verifies real layout and interaction invariants in a visible (headed)
// browser, so the run can be watched live; the browser is closed afterwards:
//   1. Active tab stays visible/scrolled into view on a 360px narrow pane.
//   2. Crash error dedup + Retry / Restart agent recovery UI works.
//   3. Inline permission decision records render cleanly.
//   4. Jump-to-latest pill scroll clearance: never overlaps the composer, and
//      bottom-most content scrolls clear above the pill's footprint (#74).
//   1b. #81: tab strip slide buttons, wheel/drag sliding, tablist and Alt+Arrow
//      switching, and no topbar control overlap at 360px.
//
// Browser detection (first hit wins):
//   $CHROME_PATH -> $PLAYWRIGHT_EXECUTABLE_PATH -> ms-playwright Chromium cache
//   -> system Google Chrome. No browser is downloaded; playwright-core only
//   drives an existing executable.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startDogfoodHost } from './dogfood-ui.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function log(msg) {
  console.log(`[dogfood:e2e] ${msg}`);
}

function fail(msg) {
  throw new Error(msg);
}

function ok(cond, msg) {
  if (!cond) fail(msg);
}

/** Candidate executables inside one ms-playwright cache entry. */
function chromiumCandidates(cacheRoot, dir) {
  return [
    path.join(cacheRoot, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    path.join(cacheRoot, dir, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    path.join(cacheRoot, dir, 'chrome-mac-x64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    path.join(cacheRoot, dir, 'chrome-linux', 'chrome'),
    path.join(cacheRoot, dir, 'chrome-win', 'chrome.exe'),
    path.join(cacheRoot, dir, 'chrome-win64', 'chrome.exe'),
  ];
}

export function detectBrowserExecutable() {
  const overrides = [
    ['CHROME_PATH', process.env.CHROME_PATH],
    ['PLAYWRIGHT_EXECUTABLE_PATH', process.env.PLAYWRIGHT_EXECUTABLE_PATH],
  ];
  for (const [name, value] of overrides) {
    if (!value) continue;
    if (!existsSync(value)) {
      fail(`${name} is set but does not exist: ${value}`);
    }
    return { executablePath: value, source: `${name} override` };
  }

  // ms-playwright cache: full Chromium builds only (highest build first).
  // Headless-shell builds are skipped — they cannot run headed/visible.
  const cacheRoots = [
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ];
  for (const cacheRoot of cacheRoots) {
    if (!existsSync(cacheRoot)) continue;
    const byVersion = (a, b) => (Number(a.match(/(\d+)/)?.[1] || 0) - Number(b.match(/(\d+)/)?.[1] || 0));
    const groups = [
      readdirSync(cacheRoot).filter((d) => /^chromium-\d+/.test(d)).sort(byVersion).reverse(),
    ];
    for (const dirs of groups) {
      for (const dir of dirs) {
        for (const candidate of chromiumCandidates(cacheRoot, dir)) {
          if (existsSync(candidate) && statSync(candidate).isFile()) {
            return { executablePath: candidate, source: `ms-playwright cache (${dir})` };
          }
        }
      }
    }
  }

  for (const candidate of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]) {
    if (existsSync(candidate)) {
      return { executablePath: candidate, source: 'system Chrome/Chromium' };
    }
  }

  fail(
    'No Chromium/Chrome executable found. Tried $CHROME_PATH, $PLAYWRIGHT_EXECUTABLE_PATH, ' +
      `${cacheRoots.join(', ')} (ms-playwright cache), and the usual system Chrome locations. ` +
      'Install Google Chrome, run `npx playwright install chromium`, or set CHROME_PATH.',
  );
}

async function findAppFrame(page) {
  for (let i = 0; i < 100; i += 1) {
    const frame = page.frames().find((f) => f.url().includes('/app.html'));
    if (frame) return frame;
    await page.waitForTimeout(100);
  }
  fail('dogfood app iframe (/app.html) never appeared');
}

function boxesOf() {
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
  };
  const main = document.querySelector('main.transcript');
  const rows = main
    ? Array.from(main.children).filter((c) =>
        /^(user-row|assistant-block|tool-group|thought-card|error-inline|perm-record|plan-card)/.test(c.className || ''),
      )
    : [];
  return {
    pill: box(document.querySelector('.jump-latest-pill')),
    wrap: box(document.querySelector('.transcript-wrap')),
    composer: box(document.querySelector('.composer-card')),
    main: box(main),
    lastRow: box(rows[rows.length - 1]),
  };
}

function noOverlap(a, b) {
  if (!a || !b) return false;
  return a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
}

async function sendPrompt(appFrame, text) {
  const textarea = appFrame.locator('textarea[aria-label^="Message"]').first();
  const send = appFrame.locator('button[aria-label="Send"]').first();
  // #99: drafts are per tab, so a tab switch still settling from the previous check
  // (optimistic switch -> acp_session_open) swaps the textarea contents. Retype if so.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await textarea.fill(text);
    try {
      await send.waitFor({ state: 'visible', timeout: 500 });
      await appFrame.waitForFunction(() => !document.querySelector('button[aria-label="Send"]')?.disabled, null, { timeout: 800 });
      break;
    } catch {
      /* tab flipped under us; fill again */
    }
  }
  await send.click();
}

async function waitForReply(appFrame, text, timeoutMs = 20_000) {
  await appFrame
    .locator('.assistant-prose', { hasText: text })
    .first()
    .waitFor({ state: 'visible', timeout: timeoutMs });
}

// #115: "+" opens a local draft; the tab only becomes a real session once a prompt is sent.
async function addRealTab(appFrame, expectedCount, label) {
  await appFrame.locator('button[aria-label="New session"]').first().click();
  await appFrame.waitForFunction(
    (n) => document.querySelectorAll('.tab-strip .tab-pill').length >= n,
    expectedCount,
    { timeout: 15_000 },
  );
  await sendPrompt(appFrame, label);
  await appFrame.waitForFunction(
    () => !document.querySelector('.tab-strip .tab-pill-wrap[data-session-id^="draft_"]'),
    null,
    { timeout: 15_000 },
  );
}

async function checkActiveTabVisibleAt360(appFrame) {
  log('check 1/5: active tab scrolled into view at 360px');
  const TAB_COUNT = 8;
  // #83: with just 2 tabs (no overflow), dragging tab 0 right past tab 1 swaps their order.
  for (let i = 0; i < 2; i += 1) {
    await addRealTab(appFrame, i + 1, `tab ${i + 1}`);
  }
  {
    const page = appFrame.page();
    // Select tab 0 so it sits cleanly at the left edge of the strip, then drag it right past tab 1.
    await appFrame.evaluate(() => document.querySelectorAll('.tab-strip .tab-pill')[0].click());
    await appFrame.waitForFunction(
      () =>
        document.querySelectorAll('.tab-strip [role="tab"]')[0]?.getAttribute('aria-selected') === 'true' &&
        document.querySelector('.tab-strip').scrollLeft < 2,
      null,
      { timeout: 5_000 },
    );
    const before2 = await appFrame.evaluate(() =>
      Array.from(document.querySelectorAll('.tab-strip .tab-pill-wrap')).map((w) => w.getAttribute('data-session-id')),
    );
    const beforeLabels = await appFrame.evaluate(() =>
      Array.from(document.querySelectorAll('.tab-strip .tab-pill-label')).map((l) => l.textContent),
    );
    const pill0 = await appFrame.locator('.tab-strip .tab-pill').nth(0).boundingBox();
    const box1 = await appFrame.locator('.tab-strip .tab-pill-wrap').nth(1).boundingBox();
    const y = pill0.y + pill0.height / 2;
    await page.mouse.move(pill0.x + pill0.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(box1.x + box1.width * 0.75, y, { steps: 6 });
    await page.mouse.up();
    const after2 = await appFrame.evaluate(() =>
      Array.from(document.querySelectorAll('.tab-strip .tab-pill-wrap')).map((w) => w.getAttribute('data-session-id')),
    );
    const afterLabels = await appFrame.evaluate(() =>
      Array.from(document.querySelectorAll('.tab-strip .tab-pill-label')).map((l) => l.textContent),
    );
    ok(
      after2[0] === before2[1] && after2[1] === before2[0],
      `2-tab drag-to-reorder must swap [model 1, model 2] -> [model 2, model 1] (before ${JSON.stringify(before2)}, after ${JSON.stringify(after2)})`,
    );
    ok(
      afterLabels[0] === beforeLabels[1] && afterLabels[1] === beforeLabels[0],
      `same-model tab labels must move with their tabs (#84: before ${JSON.stringify(beforeLabels)}, after ${JSON.stringify(afterLabels)})`,
    );
  }

  for (let i = 2; i < TAB_COUNT; i += 1) {
    await addRealTab(appFrame, i + 1, `tab ${i + 1}`);
  }
  const stripState = await appFrame.evaluate(() => {
    const strip = document.querySelector('.tab-strip');
    return { scrollWidth: strip.scrollWidth, clientWidth: strip.clientWidth };
  });
  ok(
    stripState.scrollWidth > stripState.clientWidth + 8,
    `tab strip must overflow at 360px (scrollWidth ${stripState.scrollWidth} vs clientWidth ${stripState.clientWidth}); add more tabs`,
  );

  // DOM clicks (not Playwright's actionability click) so the strip position is
  // only restored by the app's own scrollIntoView effect, which is the invariant
  // under test (#71).
  await appFrame.evaluate(() => {
    document.querySelectorAll('.tab-strip .tab-pill')[0].click();
  });
  await appFrame.waitForFunction(
    () => {
      const strip = document.querySelector('.tab-strip');
      const pill = strip?.querySelector('.tab-pill.active');
      if (!strip || !pill || pill.getAttribute('aria-selected') !== 'true') return false;
      const pr = pill.getBoundingClientRect();
      const sr = strip.getBoundingClientRect();
      return pr.left >= sr.left - 1 && pr.right <= sr.right + 1;
    },
    null,
    { timeout: 10_000 },
  );

  await appFrame.evaluate(() => {
    const pills = document.querySelectorAll('.tab-strip .tab-pill');
    pills[pills.length - 1].click();
  });
  await appFrame.waitForFunction(
    () => {
      const strip = document.querySelector('.tab-strip');
      const pill = strip?.querySelector('.tab-pill.active');
      if (!strip || !pill || pill.getAttribute('aria-selected') !== 'true') return false;
      const pr = pill.getBoundingClientRect();
      const sr = strip.getBoundingClientRect();
      return pr.left >= sr.left - 1 && pr.right <= sr.right + 1;
    },
    null,
    { timeout: 10_000 },
  );
  log('  ok: first and last (active) tab pills are fully visible inside the overflowing strip');
}

/** #81: slide buttons, wheel, keyboard, Alt+Arrow, and drag at 360px with 8 tabs. */
async function checkTabSlidingAt360(appFrame) {
  log('check 1b/5: tab strip slides and switches left/right at 360px (#81)');
  const page = appFrame.page();
  // Named waits so a stall reports which step never settled.
  const waitFor = (label, fn, arg = null) =>
    appFrame.waitForFunction(fn, arg, { timeout: 5_000 }).catch(() => fail(`timed out waiting for: ${label}`));
  const stripLeft = () => appFrame.evaluate(() => document.querySelector('.tab-strip').scrollLeft);
  const selectedIndex = () =>
    appFrame.evaluate(() => Array.from(document.querySelectorAll('.tab-strip [role="tab"]')).findIndex((t) => t.getAttribute('aria-selected') === 'true'));
  const noOverlapInTopbar = () =>
    appFrame.evaluate(() => {
      const pick = (sel) => Array.from(document.querySelectorAll(sel)).map((el) => el.getBoundingClientRect());
      const groups = {
        spaces: pick('.space-switch-btn'),
        changes: pick('.changes-pill'),
        strip: pick('.tab-strip'),
        slide: pick('.tab-slide-btn'),
        add: pick('.tab-add-btn'),
        history: pick('.history-trigger'),
        workspace: pick('.ws-chip'),
      };
      const items = Object.entries(groups).flatMap(([name, rects]) => rects.map((r) => ({ name, r })));
      for (let i = 0; i < items.length; i += 1) {
        for (let j = i + 1; j < items.length; j += 1) {
          const a = items[i].r;
          const b = items[j].r;
          const apart = a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top || b.bottom <= a.top;
          if (!apart) return `${items[i].name} overlaps ${items[j].name}`;
        }
      }
      return null;
    });
  const slideButtons = () =>
    appFrame.evaluate(() => ({
      left: document.querySelectorAll('.tab-slide-btn[aria-label="Scroll tabs left"]').length,
      right: document.querySelectorAll('.tab-slide-btn[aria-label="Scroll tabs right"]').length,
    }));

  // Active tab is the last one (check 1). Once the ‹ arrow takes room, the strip must settle
  // with only ‹ showing and the active tab still in view (a tab wider than the strip cannot
  // fit whole at this width, so it must cover the whole visible strip instead).
  const settled = () => {
    const strip = document.querySelector('.tab-strip');
    const box = strip.querySelector('.tab-pill-wrap.active')?.getBoundingClientRect();
    const bounds = strip.getBoundingClientRect();
    if (!box) return false;
    const visible = Math.min(box.right, bounds.right) - Math.max(box.left, bounds.left);
    const hiddenLeft = strip.scrollLeft > 1;
    const hiddenRight = strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1;
    const hasLeft = document.querySelectorAll('.tab-slide-btn[aria-label="Scroll tabs left"]').length === 1;
    const hasRight = document.querySelectorAll('.tab-slide-btn[aria-label="Scroll tabs right"]').length === 1;
    return visible >= Math.min(box.width, bounds.width, 40) - 1 && hasLeft === hiddenLeft && hasRight === hiddenRight;
  };
  await appFrame.waitForFunction(settled, null, { timeout: 5_000 }).catch(async () => {
    const state = await appFrame.evaluate(() => {
      const strip = document.querySelector('.tab-strip');
      return {
        labels: Array.from(document.querySelectorAll('.tab-slide-btn')).map((b) => b.getAttribute('aria-label')),
        scrollLeft: strip.scrollLeft,
        scrollWidth: strip.scrollWidth,
        clientWidth: strip.clientWidth,
      };
    });
    fail(`slide buttons never settled at the strip end: ${JSON.stringify(state)}`);
  });
  // Arrows must match the scroll metrics: ‹ only when content is hidden on the left, › only
  // when hidden on the right (the state depends on how far the strip is scrolled).
  let buttons = await slideButtons();
  const metrics = await appFrame.evaluate(() => {
    const strip = document.querySelector('.tab-strip');
    return { hiddenLeft: strip.scrollLeft > 1, hiddenRight: strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1 };
  });
  ok(buttons.left === Number(metrics.hiddenLeft) && buttons.right === Number(metrics.hiddenRight),
    `slide arrows must match hidden edges (${JSON.stringify({ buttons, metrics })})`);
  const activeCoverage = await appFrame.evaluate(() => {
    const strip = document.querySelector('.tab-strip');
    const box = strip.querySelector('.tab-pill-wrap.active').getBoundingClientRect();
    const bounds = strip.getBoundingClientRect();
    const visible = Math.min(box.right, bounds.right) - Math.max(box.left, bounds.left);
    return { visible, need: Math.min(box.width, bounds.width, 40) };
  });
  ok(
    activeCoverage.visible >= activeCoverage.need - 1,
    `the active tab must stay in view after the ‹ arrow appears (${JSON.stringify(activeCoverage)})`,
  );
  // #179: exercise the real header at each viewport width with both counters populated.
  for (const width of [1280, 560, 420, 360]) {
    const error = await appFrame.evaluate((w) => {
      const bar = document.querySelector('.topbar').cloneNode(true);
      const fixture = document.createElement('iframe');
      fixture.style.cssText = `position:fixed;width:${w}px;border:0`;
      bar.querySelector('.changes-pill').innerHTML = '<span class="changes-pill-stat">+1074</span>';
      bar.querySelector('.space-switch-btn:last-child').insertAdjacentHTML('beforeend',
        '<span class="space-switch-count">4</span><span class="space-switch-badge">1</span>');
      document.body.append(fixture);
      try {
        const doc = fixture.contentDocument;
        for (const style of document.querySelectorAll('style')) doc.head.append(style.cloneNode(true));
        doc.body.className = 'acp-shell';
        doc.body.append(bar);
        const boxes = [...bar.querySelectorAll('.space-switch-btn,.tab-strip,.tab-slide-btn,.tab-add-btn,.changes-pill,.history-trigger,.ws-chip')]
          .map(el => el.getBoundingClientRect());
        if (boxes.some((a, i) => a.left < 0 || a.right > w || boxes.slice(i + 1).some(b =>
          a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom))) return 'overlap or clipping';
        const label = bar.querySelector('[aria-selected="true"] .tab-pill-label');
        if (!label.clientWidth || label.scrollWidth > label.clientWidth) return 'truncated active label';
      } finally { fixture.remove(); }
    }, width);
    ok(!error, `${width}px header: ${error}`);
  }
  let overlap = await noOverlapInTopbar();
  ok(overlap === null, `topbar controls must not overlap at 360px: ${overlap}`);

  // ‹ slides the strip left.
  const before = await stripLeft();
  await appFrame.locator('.tab-slide-btn[aria-label="Scroll tabs left"]').click();
  await waitFor('‹ slides the strip left', (x) => document.querySelector('.tab-strip').scrollLeft < x - 4, before);
  await appFrame
    .waitForFunction(
      () => document.querySelectorAll('.tab-slide-btn[aria-label="Scroll tabs right"]').length === 1,
      null,
      { timeout: 5_000 },
    )
    .catch(async () => {
      const state = await appFrame.evaluate(() => {
        const strip = document.querySelector('.tab-strip');
        return {
          labels: Array.from(document.querySelectorAll('.tab-slide-btn')).map((b) => b.getAttribute('aria-label')),
          scrollLeft: strip.scrollLeft,
          scrollWidth: strip.scrollWidth,
          clientWidth: strip.clientWidth,
        };
      });
      fail(`› never appeared after sliding left: ${JSON.stringify(state)}`);
    });
  overlap = await noOverlapInTopbar();
  ok(overlap === null, `topbar controls must not overlap after sliding: ${overlap}`);

  // › slides back right.
  const mid = await stripLeft();
  await appFrame.locator('.tab-slide-btn[aria-label="Scroll tabs right"]').click();
  await waitFor('› slides the strip right', (x) => document.querySelector('.tab-strip').scrollLeft > x + 4, mid);

  // Vertical wheel over the strip slides it horizontally.
  const strip = appFrame.locator('.tab-strip');
  const stripBox = await strip.boundingBox();
  await page.mouse.move(stripBox.x + stripBox.width / 2, stripBox.y + stripBox.height / 2);
  const wheelStart = await stripLeft();
  await page.mouse.wheel(0, -120);
  await waitFor('wheel slides the strip', (x) => document.querySelector('.tab-strip').scrollLeft < x - 20, wheelStart);

  // Keyboard on the tablist: Home -> first, ArrowRight -> second, then Alt+Arrow steps.
  await appFrame.locator('.tab-strip [role="tab"][aria-selected="true"]').focus();
  await page.keyboard.press('Home');
  await waitFor('Home selects the first tab', () => document.querySelector('.tab-strip [role="tab"][aria-selected="true"]') === document.querySelectorAll('.tab-strip [role="tab"]')[0]);
  ok((await selectedIndex()) === 0, 'Home must select the first tab');
  await page.keyboard.press('ArrowRight');
  await waitFor('ArrowRight selects the next tab', () => document.querySelector('.tab-strip [role="tab"][aria-selected="true"]') === document.querySelectorAll('.tab-strip [role="tab"]')[1]);
  ok((await selectedIndex()) === 1, 'ArrowRight must select the next tab');
  await page.keyboard.press('Alt+ArrowLeft');
  await waitFor('Home selects the first tab', () => document.querySelector('.tab-strip [role="tab"][aria-selected="true"]') === document.querySelectorAll('.tab-strip [role="tab"]')[0]);
  ok((await selectedIndex()) === 0, 'Alt+ArrowLeft must select the previous tab');
  await page.keyboard.press('Alt+ArrowRight');
  await waitFor('ArrowRight selects the next tab', () => document.querySelector('.tab-strip [role="tab"][aria-selected="true"]') === document.querySelectorAll('.tab-strip [role="tab"]')[1]);
  ok((await selectedIndex()) === 1, 'Alt+ArrowRight must select the next tab');
  await waitFor('active tab stays in view after keyboard steps', () => {
    const strip = document.querySelector('.tab-strip');
    const box = strip.querySelector('.tab-pill-wrap.active')?.getBoundingClientRect();
    const bounds = strip.getBoundingClientRect();
    if (!box) return false;
    const visible = Math.min(box.right, bounds.right) - Math.max(box.left, bounds.left);
    return visible >= Math.min(box.width, bounds.width, 40) - 1;
  });

  // #83: drag-to-reorder tabs (dragging the first visible tab past the second swaps their order
  // without switching the active tab or swallowing the next click).
  await page.keyboard.press('Home');
  await appFrame
    .waitForFunction(
      () =>
        document.querySelectorAll('.tab-strip [role="tab"]')[0]?.getAttribute('aria-selected') === 'true' &&
        document.querySelector('.tab-strip').scrollLeft < 2,
      null,
      { timeout: 5_000 },
    )
    .catch(async () => {
      const st = await appFrame.evaluate(() => ({
        active: document.activeElement?.className,
        selIdx: Array.from(document.querySelectorAll('.tab-strip [role="tab"]')).findIndex((t) => t.getAttribute('aria-selected') === 'true'),
        sl: document.querySelector('.tab-strip')?.scrollLeft,
        cw: document.querySelector('.tab-strip')?.clientWidth,
        sw: document.querySelector('.tab-strip')?.scrollWidth,
      }));
      fail(`timed out waiting for: Home returns to first tab and scrolls strip to start (${JSON.stringify(st)})`);
    });
  const orderBefore = await appFrame.evaluate(() =>
    Array.from(document.querySelectorAll('.tab-strip .tab-pill-wrap')).map((w) => w.getAttribute('data-session-id')),
  );
  const activeIdBeforeDrag = await appFrame.evaluate(() =>
    document.querySelector('.tab-strip .tab-pill-wrap.active')?.getAttribute('data-session-id'),
  );
  // Headed Chrome can still be animating the strip (Home scroll/settle) when
  // drag boxes are first measured; a stale box puts the pointerdown on the
  // tab's close (×) button, which TopBar ignores for drags. Poll until both
  // boxes stop moving, and start from the pill button itself (its center can
  // never be the close button), as in check 1.
  const stableBox = async (locator) => {
    let prev = null;
    for (let i = 0; i < 20; i += 1) {
      const box = await locator.boundingBox();
      if (box && prev && Math.abs(box.x - prev.x) < 0.5 && Math.abs(box.y - prev.y) < 0.5) return box;
      prev = box;
      await page.waitForTimeout(100);
    }
    return prev;
  };
  const firstPillBox = await stableBox(appFrame.locator('.tab-strip .tab-pill').nth(0));
  const secondTabBox = await stableBox(appFrame.locator('.tab-strip .tab-pill-wrap').nth(1));
  const dragFromX = firstPillBox.x + firstPillBox.width / 2;
  const dragY = firstPillBox.y + firstPillBox.height / 2;
  const dragToX = secondTabBox.x + secondTabBox.width * 0.75;
  await page.mouse.move(dragFromX, dragY);
  await page.mouse.down();
  await page.mouse.move(dragFromX + 3, dragY, { steps: 1 });
  await page.mouse.move(dragToX, dragY, { steps: 5 });
  await page.mouse.up();
  const orderAfter = await appFrame.evaluate(() =>
    Array.from(document.querySelectorAll('.tab-strip .tab-pill-wrap')).map((w) => w.getAttribute('data-session-id')),
  );
  ok(
    orderAfter[0] === orderBefore[1] && orderAfter[1] === orderBefore[0],
    `dragging tab 0 past tab 1 midpoint must swap them (before ${JSON.stringify(orderBefore.slice(0, 2))}, after ${JSON.stringify(orderAfter.slice(0, 2))})`,
  );
  const activeIdAfterDrag = await appFrame.evaluate(() =>
    document.querySelector('.tab-strip .tab-pill-wrap.active')?.getAttribute('data-session-id'),
  );
  ok(activeIdAfterDrag === activeIdBeforeDrag, 'drag-reordering a tab must not switch the selected tab');

  // The click suppression must not swallow the next real click.
  await appFrame.locator('.tab-strip .tab-pill').nth(0).click();
  await appFrame.waitForFunction(() => document.querySelectorAll('.tab-strip [role="tab"]')[0]?.getAttribute('aria-selected') === 'true', null, { timeout: 5_000 });
  ok((await selectedIndex()) === 0, 'a plain click after a drag must still select its tab');
  overlap = await noOverlapInTopbar();
  ok(overlap === null, `topbar controls must not overlap after drag: ${overlap}`);
  log('  ok: slide buttons appear only on overflowing sides, wheel scroll, drag-to-reorder, tablist + Alt+Arrow switch, no topbar overlap at 360px');
}

async function checkCrashDedupAndRecovery(appFrame) {
  log('check 2/5: crash error dedup + Retry / Restart agent');
  await sendPrompt(appFrame, '[crash]');
  await appFrame.locator('.error-inline').first().waitFor({ state: 'visible', timeout: 20_000 });
  ok(
    (await appFrame.locator('.error-inline').count()) === 1,
    'the crashed turn must produce exactly one inline error row',
  );
  // Give the dedupled agent/status crash event a moment to land; the banner must
  // stay suppressed because the transcript already ends with the error row.
  await appFrame.waitForTimeout(800);
  ok(
    (await appFrame.locator('.error-banner').count()) === 0,
    'crash banner must be deduplicated away behind the inline error row (#73)',
  );
  const retryBtn = appFrame.locator('.error-recovery-btn', { hasText: 'Retry' });
  const restartBtn = appFrame.locator('.error-recovery-btn', { hasText: 'Restart agent' });
  await retryBtn.first().waitFor({ state: 'visible', timeout: 10_000 });
  await restartBtn.first().waitFor({ state: 'visible', timeout: 10_000 });

  // Retry re-sends the last prompt ([crash]) which crashes the mock agent again.
  await retryBtn.first().click();
  await appFrame.waitForFunction(
    () => document.querySelectorAll('.error-inline').length >= 2,
    null,
    { timeout: 20_000 },
  );
  await appFrame.waitForTimeout(800);
  ok(
    (await appFrame.locator('.error-banner').count()) === 0,
    'second crash must stay deduplicated too',
  );

  // Restart agent force-probes a fresh connection; the next prompt must succeed.
  await restartBtn.first().click();
  await appFrame.waitForTimeout(500);
  await sendPrompt(appFrame, 'hello after crash');
  await waitForReply(appFrame, 'Mock reply: hello after crash');
  log('  ok: inline-only crash surface, Retry re-sends, Restart agent recovers');
}

async function checkPermissionRecord(appFrame) {
  log('check 3/5: inline permission decision record');
  await sendPrompt(appFrame, '[ask]');
  const allowBtn = appFrame.locator('.perm-banner .perm-btn', { hasText: 'Allow once' }).first();
  await allowBtn.waitFor({ state: 'visible', timeout: 20_000 });
  await allowBtn.click();

  const record = appFrame.locator('.perm-record.allowed', { hasText: 'Allowed once: Run shell command: npm test' }).first();
  await record.waitFor({ state: 'visible', timeout: 20_000 });
  ok(
    (await appFrame.locator('.perm-record').count()) === 1,
    'exactly one permission record row must render',
  );
  await appFrame
    .locator('.assistant-prose', { hasText: 'Approved via allow_once' })
    .first()
    .waitFor({ state: 'visible', timeout: 20_000 });

  // "renders cleanly": the one-line record stays inside the transcript's box at
  // the 360px pane width — no horizontal overflow.
  const fit = await appFrame.evaluate(() => {
    const rec = document.querySelector('.perm-record');
    const main = document.querySelector('main.transcript');
    if (!rec || !main) return null;
    const r = rec.getBoundingClientRect();
    const m = main.getBoundingClientRect();
    return { left: r.left, right: r.right, mainLeft: m.left, mainRight: m.right, height: r.height };
  });
  ok(fit, 'permission record box measurable');
  ok(fit.right <= fit.mainRight + 1 && fit.left >= fit.mainLeft - 1, `record must fit inside the transcript (got ${JSON.stringify(fit)})`);
  ok(fit.height < 48, `record must stay a compact one-liner (height ${fit.height}px)`);
  ok(
    (await appFrame.locator('.perm-banner').count()) === 0,
    'permission banner must disappear after the decision',
  );
  log('  ok: Allowed once record renders once, fits the 360px transcript, banner clears');
}

async function checkElicitationForm(appFrame) {
  log('check 5b/5: agent question form renders and answers (#156)');
  await sendPrompt(appFrame, '[question]');
  const card = appFrame.locator('form.perm-card', { hasText: 'Which package manager?' }).first();
  await card.waitFor({ state: 'visible', timeout: 20_000 });
  const answerBtn = card.locator('.elicit-actions .perm-btn.primary');
  ok(await answerBtn.isDisabled(), 'Answer is disabled before a required choice is made');
  await card.locator('.elicit-option', { hasText: 'npm' }).first().locator('input[type="radio"]').click();
  ok(await answerBtn.isEnabled(), 'Answer enables once the required choice is made');
  ok((await card.locator('.elicit-input').count()) >= 1, 'custom-answer input renders next to the options');
  await answerBtn.click();
  const answered = appFrame.locator('.assistant-prose', { hasText: 'Question answered:' }).first();
  await answered.waitFor({ state: 'visible', timeout: 20_000 });
  ok((await answered.textContent())?.includes('"pm":"npm"'), 'the selected option reaches the model');
  ok((await appFrame.locator('form.perm-card').count()) === 0, 'question form clears after answering');

  // Cancel path: the model continues without an answer.
  await sendPrompt(appFrame, '[question]');
  const card2 = appFrame.locator('form.perm-card', { hasText: 'Which package manager?' }).first();
  await card2.waitFor({ state: 'visible', timeout: 20_000 });
  await card2.locator('.elicit-actions .perm-btn', { hasText: 'Cancel' }).click();
  await appFrame
    .locator('.assistant-prose', { hasText: 'Question cancelled.' })
    .first()
    .waitFor({ state: 'visible', timeout: 20_000 });
  log('  ok: question form renders options + custom input, answers and cancels');
}

async function checkJumpPillClearance(appFrame) {
  log('check 4/5: jump-to-latest pill scroll clearance');
  // Grow the transcript until it overflows the pane.
  for (let i = 1; i <= 6; i += 1) {
    await sendPrompt(appFrame, `filler turn ${i}`);
    await waitForReply(appFrame, `Mock reply: filler turn ${i}`);
  }
  const overflowing = await appFrame.evaluate(() => {
    const main = document.querySelector('main.transcript');
    return Boolean(main && main.scrollHeight - main.clientHeight > 120);
  });
  ok(overflowing, 'transcript must overflow the pane before the scroll checks');

  // Scroll up like a user reading history; the pill must appear.
  await appFrame.evaluate(() => {
    const main = document.querySelector('main.transcript');
    main.scrollTop = Math.max(0, main.scrollHeight - main.clientHeight - 400);
  });
  const pill = appFrame.locator('.jump-latest-pill');
  await pill.first().waitFor({ state: 'visible', timeout: 10_000 });
  const boxes = await appFrame.evaluate(boxesOf);
  ok(boxes.pill && boxes.wrap && boxes.composer, 'pill/wrap/composer boxes measurable');
  ok(
    boxes.pill.top >= boxes.wrap.top - 1 &&
      boxes.pill.bottom <= boxes.wrap.bottom + 1 &&
      boxes.pill.left >= boxes.wrap.left - 1 &&
      boxes.pill.right <= boxes.wrap.right + 1,
    `pill must stay inside the transcript area (got ${JSON.stringify(boxes.pill)} vs wrap ${JSON.stringify(boxes.wrap)})`,
  );
  ok(
    noOverlap(boxes.pill, boxes.composer),
    `pill must never overlap the composer (pill ${JSON.stringify(boxes.pill)} composer ${JSON.stringify(boxes.composer)})`,
  );

  // Jump back: pill hides and the transcript pins to the bottom again.
  await pill.first().click();
  await appFrame.waitForFunction(
    () => document.querySelectorAll('.jump-latest-pill').length === 0,
    null,
    { timeout: 10_000 },
  );
  await appFrame.waitForFunction(
    () => {
      const main = document.querySelector('main.transcript');
      return Boolean(main && main.scrollHeight - main.scrollTop - main.clientHeight <= 36);
    },
    null,
    { timeout: 10_000 },
  );

  // #74 clearance: fully scrolled, the bottom-most row must sit clear above the
  // pill's footprint (pill ≈ 26px tall + 10px offset inside the wrap).
  const bottom = await appFrame.evaluate(boxesOf);
  ok(bottom.lastRow, 'a bottom-most transcript row must exist');
  const pillZoneTop = bottom.main.bottom - 36;
  ok(
    bottom.lastRow.bottom <= pillZoneTop + 2,
    `bottom content must scroll clear above the pill footprint (last row bottom ${bottom.lastRow.bottom} vs pill zone top ${pillZoneTop})`,
  );
  log('  ok: pill inside transcript, clear of the composer, and bottom content clears its footprint');
}

/** #116: the trailing tool group must not bounce mid-turn, and a wheel-up inside a nested scroller must not kill auto-follow. */
async function checkToolBurstAutoFollow(appFrame) {
  log('check 4b/5: tool-burst auto-follow continuity and nested-scroller wheel (#116)');

  // Sample after every painted frame while a sequential tool burst runs. Sampling
  // inside rAF would race the app's own pin rAF; a `setTimeout` after the frame
  // measures what the user actually saw. One off-bottom frame at a growth
  // boundary is the inherent rAF pin lag — a sustained run is a real stall.
  await appFrame.evaluate(() => {
    const main = document.querySelector('main.transcript');
    const probe = {
      flips: 0,
      midTurnCollapses: 0,
      maxDistance: 0,
      maxConsecutiveOff: 0,
      run: 0,
      last: document.querySelectorAll('.tool-group-list').length,
      frames: 0,
    };
    window.__followProbe = probe;
    const tick = () => {
      const open = document.querySelectorAll('.tool-group-list').length;
      const running = document.querySelectorAll('.tool-spinner').length > 0;
      if (open !== probe.last) {
        probe.flips += 1;
        if (open < probe.last && running) probe.midTurnCollapses += 1;
        probe.last = open;
      }
      const d = main.scrollHeight - main.scrollTop - main.clientHeight;
      if (d > probe.maxDistance) probe.maxDistance = d;
      if (d > 36) {
        probe.run += 1;
        if (probe.run > probe.maxConsecutiveOff) probe.maxConsecutiveOff = probe.run;
      } else {
        probe.run = 0;
      }
      probe.frames += 1;
      window.__followRaf = requestAnimationFrame(() => setTimeout(tick, 0));
    };
    window.__followRaf = requestAnimationFrame(() => setTimeout(tick, 0));
  });

  await sendPrompt(appFrame, '[tools:24]');
  await waitForReply(appFrame, 'Mock reply: [tools:24]', 40_000);
  const burst = await appFrame.evaluate(() => {
    const p = window.__followProbe;
    cancelAnimationFrame(window.__followRaf);
    delete window.__followProbe;
    delete window.__followRaf;
    const main = document.querySelector('main.transcript');
    return {
      flips: p.flips,
      midTurnCollapses: p.midTurnCollapses,
      maxDistance: Math.round(p.maxDistance),
      maxConsecutiveOff: p.maxConsecutiveOff,
      frames: p.frames,
      endDistance: Math.round(main.scrollHeight - main.scrollTop - main.clientHeight),
      endPill: Boolean(document.querySelector('.jump-latest-pill')),
    };
  });
  ok(burst.frames > 30, `the burst probe must have sampled frames (${burst.frames})`);
  ok(
    burst.midTurnCollapses === 0,
    `the trailing tool group must never collapse while a tool is running (saw ${burst.midTurnCollapses} mid-turn collapses, ${burst.flips} transitions)`,
  );
  ok(
    burst.maxConsecutiveOff <= 1,
    `the transcript must not stall off the bottom during a tool burst (${burst.maxConsecutiveOff} consecutive frames off, max ${burst.maxDistance}px)`,
  );
  ok(
    burst.endDistance <= 36 && !burst.endPill,
    `the transcript must end the burst pinned to the bottom (distance ${burst.endDistance}px, pill ${burst.endPill})`,
  );

  // A wheel-up inside the nested (capped, scrollable) tool-output box belongs to
  // that box; auto-follow must survive it.
  await sendPrompt(appFrame, '[longtool:600:60] [fail]');
  await waitForReply(appFrame, 'long tool with 600 lines', 40_000);
  const before = await appFrame.evaluate(() => {
    const main = document.querySelector('main.transcript');
    return {
      distance: Math.round(main.scrollHeight - main.scrollTop - main.clientHeight),
      pill: Boolean(document.querySelector('.jump-latest-pill')),
    };
  });
  ok(
    before.distance <= 36 && !before.pill,
    `the transcript must be pinned before the nested wheel (distance ${before.distance}px, pill ${before.pill})`,
  );

  // Control: a plain follow-up turn must still auto-follow (proves the transcript
  // is sticky, not merely sitting at the bottom).
  await sendPrompt(appFrame, 'control follow-up');
  await waitForReply(appFrame, 'Mock reply: control follow-up');
  // The reply renders before the transcript's animation-frame scroll.
  const waitForPin = () => appFrame.waitForFunction(() => {
    const main = document.querySelector('main.transcript');
    return main && main.scrollHeight - main.scrollTop - main.clientHeight <= 36;
  }, null, { timeout: 5_000 });
  await waitForPin();
  const control = await appFrame.evaluate(() => {
    const main = document.querySelector('main.transcript');
    return {
      distance: Math.round(main.scrollHeight - main.scrollTop - main.clientHeight),
      pill: Boolean(document.querySelector('.jump-latest-pill')),
    };
  });
  ok(
    control.distance <= 36 && !control.pill,
    `the transcript must auto-follow a plain follow-up turn (distance ${control.distance}px, pill ${control.pill})`,
  );

  const inner = await appFrame.evaluate(() => {
    const el = document.querySelector('.tool-output');
    if (!el) return null;
    el.scrollTop = 40; // the user has scrolled the inner box
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true, cancelable: true }));
    return { scrollTop: Math.round(el.scrollTop), scrollable: Math.round(el.scrollHeight - el.clientHeight) };
  });
  ok(inner, 'the failed long tool must render a .tool-output box');
  ok(
    inner.scrollable > 40 && inner.scrollTop > 0,
    `the nested tool output must actually consume the wheel (${JSON.stringify(inner)})`,
  );

  await sendPrompt(appFrame, 'follow-up after nested wheel');
  await waitForReply(appFrame, 'Mock reply: follow-up after nested wheel');
  // Scrolling a 600-line output box makes Chrome repaint slowly, so the
  // app's pin can land a few frames late — wait for it instead of sampling once.
  await waitForPin()
    .catch(() => fail('auto-follow must survive a wheel-up inside a nested scroller (never re-pinned)'));
  const after = await appFrame.evaluate(() => {
    const main = document.querySelector('main.transcript');
    return {
      distance: Math.round(main.scrollHeight - main.scrollTop - main.clientHeight),
      pill: Boolean(document.querySelector('.jump-latest-pill')),
    };
  });
  ok(
    after.distance <= 36 && !after.pill,
    `auto-follow must survive a wheel-up inside a nested scroller (distance ${after.distance}px, pill ${after.pill})`,
  );
  log('  ok: tool group opens once per turn, transcript stays pinned, nested-scroller wheel keeps auto-follow');
}

async function historyCount(appFrame) {
  const menu = appFrame.locator('.popover[aria-label="Sessions"]');
  if (!(await menu.count())) await appFrame.locator('.history-trigger').first().click();
  await menu.first().waitFor({ state: 'visible', timeout: 5_000 });
  const n = await appFrame.evaluate(
    () => document.querySelectorAll('.popover[aria-label="Sessions"] .popover-row').length,
  );
  await appFrame.locator('.history-trigger').first().click();
  await menu.first().waitFor({ state: 'detached', timeout: 5_000 });
  return n;
}

async function checkDraftTabLifecycle(appFrame) {
  log('check 5/5: + opens a local draft that persists only after the first prompt (#115)');
  const tabCount = () => appFrame.evaluate(() => document.querySelectorAll('.tab-strip .tab-pill-wrap').length);
  const draftCount = () =>
    appFrame.evaluate(() => document.querySelectorAll('.tab-strip .tab-pill-wrap[data-session-id^="draft_"]').length);
  const realTabs = await tabCount();
  const history = await historyCount(appFrame);

  await appFrame.locator('button[aria-label="New session"]').first().click();
  await appFrame.waitForFunction(() => document.querySelector('.tab-strip .tab-pill-wrap[data-session-id^="draft_"]'), null, { timeout: 5_000 });
  ok((await tabCount()) === realTabs + 1, 'the draft appears as one extra tab');
  {
    const h = await historyCount(appFrame);
    ok(h === history, `a draft never shows up in History (was ${history}, now ${h})`);
  }

  // + again reuses the same draft.
  await appFrame.locator('button[aria-label="New session"]').first().click();
  ok((await draftCount()) === 1, 'a second + reuses the draft tab');

  // Closing an unprompted draft is immediate: no confirmation dialog.
  await appFrame.locator('.tab-pill-wrap[data-session-id^="draft_"] .tab-close-btn').first().click();
  await appFrame.waitForFunction(() => !document.querySelector('.tab-strip .tab-pill-wrap[data-session-id^="draft_"]'), null, { timeout: 5_000 });
  ok(!(await appFrame.locator('.tab-delete-popover').count()), 'closing a draft shows no Delete? confirmation');
  ok((await tabCount()) === realTabs, 'tab count returns to the real tabs');
  ok((await historyCount(appFrame)) === history, 'closing a draft leaves History unchanged');

  // First prompt turns the draft into a real, persisted session.
  await appFrame.locator('button[aria-label="New session"]').first().click();
  await appFrame.waitForFunction(() => document.querySelector('.tab-strip .tab-pill-wrap[data-session-id^="draft_"]'), null, { timeout: 5_000 });
  await sendPrompt(appFrame, 'draft materializes');
  await waitForReply(appFrame, 'Mock reply: draft materializes');
  ok((await draftCount()) === 0, 'no draft tab remains after the first prompt');
  ok((await tabCount()) === realTabs + 1, 'the draft became exactly one real tab');
  ok((await historyCount(appFrame)) === history + 1, 'the materialized session is now in History');
  log('  ok: draft is local until the first prompt, closes without confirmation, then persists');
}

async function checkGeminiClose(page, url) {
  // Present an existing mock session as a legacy delegation without a last turn.
  await page.route('**/api/tools/call', async (route) => {
    const { name } = route.request().postDataJSON();
    if (!['acp_bootstrap', 'acp_session_open'].includes(name)) return route.continue();
    const response = await route.fetch();
    const json = await response.json();
    const data = json.structuredContent;
    const session = data.sessions?.[0] ?? data.session;
    Object.assign(session, { origin: 'gemini', lastTurn: null, title: 'Check a long delegated task title for clipping' });
    if (data.sessions) data.activeSession = null;
    await route.fulfill({ response, json });
  });
  await page.setViewportSize({ width: 1800, height: 800 });
  await page.goto(url);
  const frame = await findAppFrame(page);
  await frame.locator('.space-switch-btn').filter({ hasText: 'Agents' }).click();
  for (const theme of ['dark', 'light']) {
    if (await page.locator('html').getAttribute('data-theme') !== theme) await page.click('#theme-toggle');
    for (const width of [360, 420, 560, 1280]) {
      await page.locator('#pane-wrap').evaluate((el, w) => {
        el.style.transition = 'none';
        el.style.width = `${w}px`;
      }, width);
      const narrow = width < 540;
      const close = frame.locator(narrow ? '.gs-chip-close' : '.gs-side .gs-row-close');
      await close.click({ trial: true, timeout: 5000 });
      if (narrow) {
        await frame.click('.gs-all');
        await frame.locator('.gs-overlay .gs-row-close').click({ trial: true });
        await frame.click('.gs-all');
      }
      ok(await frame.evaluate(() => [...document.querySelectorAll('.gs-chip-title, .gs-row-time')].every((label) =>
        label.getBoundingClientRect().right <= label.closest('button').nextElementSibling.getBoundingClientRect().left
      )), `close overlaps text at ${width}px (${theme})`);
    }
  }
  await frame.click('.gs-side .gs-row-close');
  await frame.locator('.gs-empty').waitFor({ timeout: 5000 });
  log('Agents close checked in both themes at 360, 420, 560 and 1280px');
}

async function main() {
  if (!existsSync(path.join(PLUGIN_ROOT, 'src', 'ui', 'sessionEventReducer.ts'))) {
    // Sanity guard: the script must run from the repo checkout.
    fail(`run this from the acp-agy repo (expected under ${PLUGIN_ROOT})`);
  }
  // Always rebuild so the E2E exercises the current src/ui bundle.
  log('building dist/app.html');
  execFileSync(process.execPath, [path.join(PLUGIN_ROOT, 'build.mjs')], { stdio: 'inherit' });

  const { executablePath, source } = detectBrowserExecutable();
  log(`browser: ${source} -> ${executablePath}`);

  // Equivalent to `scripts/dogfood-ui.mjs --mock` (mock agent on, 360px pane).
  const host = await startDogfoodHost({
    port: 0,
    includeMock: true,
    initialWidth: 360,
    enableSse: true,
  });
  log(`dogfood host: ${host.url} (cwd ${host.cwd}, sse ${host.sseOrigin || 'off'})`);

  // Visible (headed) so the run can be watched live; closed in finally below.
  const browser = await chromium.launch({ executablePath, headless: false });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 640 } });
    page.on('pageerror', (err) => fail(`uncaught page error in app iframe: ${err.message}`));
    await page.goto(host.url);
    const appFrame = await findAppFrame(page);
    await appFrame
      .locator('textarea[aria-label^="Message"]')
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 });
    log('app booted inside the 360px pane');

    await checkActiveTabVisibleAt360(appFrame);
    await checkTabSlidingAt360(appFrame);
    await checkCrashDedupAndRecovery(appFrame);
    await checkPermissionRecord(appFrame);
    await checkJumpPillClearance(appFrame);
    await checkToolBurstAutoFollow(appFrame);
    await checkDraftTabLifecycle(appFrame);
    await checkElicitationForm(appFrame);
    await checkGeminiClose(page, host.url);

    log('all dogfood E2E checks passed');
  } finally {
    await browser.close().catch(() => {});
    await host.close();
  }
}

main().catch((err) => {
  console.error(`[dogfood:e2e] FAILED: ${err?.message || err}`);
  process.exitCode = 1;
});
