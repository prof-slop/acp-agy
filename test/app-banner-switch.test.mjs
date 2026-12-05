import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function extractCssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1] : null;
}

async function loadAgentErrors() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/agentErrors.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('error-banner CSS provides opaque surface, bottom separation, and button alignment (#40)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const bannerRule = extractCssRuleBody(css, '.error-banner');
  assert.ok(bannerRule, '.error-banner rule must exist');
  assert.match(bannerRule, /margin:\s*8px\s+12px\s+6px\s*;/, '.error-banner must have bottom margin');
  assert.match(bannerRule, /background:\s*var\(--danger-bg\)\s*;/, 'must keep --danger-bg fallback');
  assert.match(bannerRule, /background:\s*color-mix\(in srgb,\s*var\(--danger\)\s+\d+%,\s*var\(--bg\)\)\s*;/, 'must layer opaque color-mix over --bg');
  assert.match(bannerRule, /border:\s*1px solid var\(--danger-border\)\s*;/);

  const btnRule = extractCssRuleBody(css, '.error-banner button');
  assert.ok(btnRule, '.error-banner button rule must exist');
  assert.match(btnRule, /flex:\s*0\s+0\s+auto\s*;/);
  assert.match(btnRule, /line-height:\s*1\s*;/);
  assert.match(btnRule, /padding:\s*2px\s+4px\s*;/);
});

test('formatAgentErrorBanner tailors recovery hints per agent and avoids hardcoded Claude/Codex hint (#40)', async () => {
  const { formatAgentErrorBanner } = await loadAgentErrors();
  const agents = [
    { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
    { id: 'codex', name: 'Codex', builtIn: true, status: 'available' },
    { id: 'opencode', name: 'OpenCode', builtIn: true, status: 'available' },
    { id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available' },
    { id: 'custom-cli', name: 'Custom CLI', builtIn: false, status: 'available', hint: 'Run `custom-cli auth` to sign in.' },
  ];

  const claudeMsg = formatAgentErrorBanner({ agentId: 'claude', error: 'ACP agent "claude" exited (code 1)' }, agents);
  assert.match(claudeMsg, /claude login/);
  assert.doesNotMatch(claudeMsg, /codex login/);

  const codexMsg = formatAgentErrorBanner({ agentId: 'codex', error: 'ACP agent "codex" exited (code 1).' }, agents);
  assert.match(codexMsg, /codex login/);
  assert.doesNotMatch(codexMsg, /claude login/);
  assert.doesNotMatch(codexMsg, /\.\./, 'must not double trailing periods');

  const opencodeMsg = formatAgentErrorBanner({ agentId: 'opencode', error: 'ACP agent "opencode" exited (code 1)' }, agents);
  assert.match(opencodeMsg, /OpenCode provider\/auth config \(`opencode`\)/);
  assert.doesNotMatch(opencodeMsg, /claude login|codex login/);

  const mockMsg = formatAgentErrorBanner({ agentId: 'mock', error: 'ACP agent "mock" exited (code 1)' }, agents);
  assert.equal(mockMsg, 'ACP agent "mock" exited (code 1)');
  assert.doesNotMatch(mockMsg, /claude login|codex login/);

  const customMsg = formatAgentErrorBanner({ agentId: 'custom-cli', error: 'Auth failed' }, agents);
  assert.equal(customMsg, 'Auth failed. Run `custom-cli auth` to sign in.');

  const emptyMsg = formatAgentErrorBanner({}, agents);
  assert.equal(emptyMsg, 'ACP agent exited unexpectedly.');
  assert.doesNotMatch(emptyMsg, /claude login|codex login/);

  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /formatAgentErrorBanner\(evt\.payload,\s*agentsRef\.current\)/);
  assert.doesNotMatch(appSrc, /run `claude login` or `codex login` in terminal/);
});
