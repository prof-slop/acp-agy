#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STANDARD_LABELS = [
  { name: 'P0', color: 'b60205', description: 'Critical correctness, security, or severe performance issue' },
  { name: 'P1', color: 'd93f0b', description: 'High-priority bug or robustness issue' },
  { name: 'P2', color: 'fbca04', description: 'Tooling, polish, or nice-to-have improvement' },
  { name: 'perf', color: '0e8a16', description: 'Performance or resource usage' },
  { name: 'security', color: 'ee0701', description: 'Security boundary or sandboxing' },
  { name: 'server', color: '1d76db', description: 'MCP server, ACP bridge, hooks, or stores' },
  { name: 'ui', color: '5319e7', description: 'React side-pane / sidebar MCP App UI' },
];

export function parseCliArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const command = args[0] || 'help';
  const positionals = [];
  const flags = {};

  for (let i = 1; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = 'true';
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags };
}

function splitLabels(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildGhArgs({ command, positionals = [], flags = {} }, { isTTY = true } = {}) {
  const repoArgs = flags.repo ? ['--repo', String(flags.repo)] : [];

  if (command === 'list') {
    const out = ['issue', 'list', ...repoArgs, '--state', String(flags.state || 'open'), '--limit', String(flags.limit || 50)];
    for (const label of splitLabels(flags.label || flags.labels)) {
      out.push('--label', label);
    }
    if (flags.json === 'true') {
      out.push('--json', 'number,title,state,labels,url,updatedAt');
    }
    return out;
  }

  if (command === 'view') {
    const num = positionals[0];
    if (!num) throw new Error('Missing issue number for "view".');
    // Without a TTY, `gh issue view --comments` prints only comments (nothing for
    // issues without comments), so fetch JSON and format it ourselves.
    if (!isTTY) {
      return ['issue', 'view', String(num), ...repoArgs, '--json', 'number,title,state,labels,body,comments,url'];
    }
    return ['issue', 'view', String(num), ...repoArgs, '--comments'];
  }

  if (command === 'create') {
    const title = String(flags.title || '').trim();
    if (!title) throw new Error('Missing required --title flag for "create".');
    const body = String(flags.body || '').trim();
    const out = ['issue', 'create', ...repoArgs, '--title', title, '--body', body];
    for (const label of splitLabels(flags.labels || flags.label)) {
      out.push('--label', label);
    }
    return out;
  }

  if (command === 'comment') {
    const num = positionals[0];
    const body = String(flags.body || '').trim();
    if (!num) throw new Error('Missing issue number for "comment".');
    if (!body) throw new Error('Missing required --body flag for "comment".');
    return ['issue', 'comment', String(num), ...repoArgs, '--body', body];
  }

  if (command === 'close') {
    const num = positionals[0];
    if (!num) throw new Error('Missing issue number for "close".');
    const parts = [];
    if (flags.commit) parts.push(`Fixed in commit \`${String(flags.commit).trim()}\`.`);
    if (flags.note) parts.push(String(flags.note).trim());
    const out = ['issue', 'close', String(num), ...repoArgs];
    if (parts.length > 0) {
      out.push('--comment', parts.join('\n\n'));
    }
    return out;
  }

  throw new Error(`Unsupported command: ${command}`);
}

export function formatIssueView(issue) {
  const labels = (issue.labels || []).map((l) => l.name).join(', ');
  const lines = [`#${issue.number} ${issue.title}`, `State: ${issue.state}`, `Labels: ${labels || '(none)'}`];
  if (issue.url) lines.push(`URL: ${issue.url}`);
  lines.push('', issue.body ? issue.body : '(no description)');
  for (const c of issue.comments || []) {
    lines.push('', `--- ${c.author?.login || 'unknown'} commented${c.createdAt ? ` on ${c.createdAt}` : ''} ---`, c.body || '');
  }
  return lines.join('\n');
}

function runGh(args) {
  const res = spawnSync('gh', args, { stdio: 'inherit' });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function initLabels(repo) {
  const repoArgs = repo ? ['--repo', String(repo)] : [];
  for (const lbl of STANDARD_LABELS) {
    const res = spawnSync(
      'gh',
      ['label', 'create', lbl.name, '--color', lbl.color, '--description', lbl.description, '--force', ...repoArgs],
      { encoding: 'utf8' },
    );
    if (res.status === 0) {
      console.log(`Synced label: ${lbl.name}`);
    } else {
      console.error(`Failed label ${lbl.name}: ${(res.stderr || res.stdout || '').trim()}`);
      process.exit(res.status ?? 1);
    }
  }
}

function printHelp() {
  console.log(`Usage: node scripts/gh-issues.mjs <command> [args] [flags]

Commands:
  init-labels                                         Create/sync P0/P1/P2/perf/security/server/ui labels
  list [--state open|closed|all] [--label P0] [--json]
  view <number>                                       Show issue details and comments
  create --title "..." --body "..." [--labels "bug,P0,server"]
  comment <number> --body "..."                       Add a progress or review comment
  close <number> [--commit <sha>] [--note "..."]      Close issue with fix summary and commit SHA`);
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isEntrypoint(import.meta.url)) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.command === 'help' || parsed.command === '--help' || parsed.command === '-h') {
    printHelp();
    process.exit(0);
  }
  if (parsed.command === 'init-labels') {
    initLabels(parsed.flags.repo);
    process.exit(0);
  }
  try {
    const isTTY = Boolean(process.stdout.isTTY);
    const ghArgs = buildGhArgs(parsed, { isTTY });
    if (parsed.command === 'view' && !isTTY) {
      const res = spawnSync('gh', ghArgs, { encoding: 'utf8' });
      if (res.error) throw res.error;
      if (res.status !== 0) {
        process.stderr.write(res.stderr || '');
        process.exit(res.status ?? 1);
      }
      console.log(formatIssueView(JSON.parse(res.stdout)));
    } else {
      runGh(ghArgs);
    }
  } catch (err) {
    console.error(err.message || String(err));
    process.exit(1);
  }
}
