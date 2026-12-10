import type { TranscriptItem } from './types';

// Presentation helpers for tool rows and per-turn attribution (#45).

export type ToolKindName = 'read' | 'edit' | 'execute' | 'search' | 'fetch' | 'other';

const GLYPHS: Record<ToolKindName, string> = {
  read: '▤',
  edit: '✎',
  execute: '›_',
  search: '⌕',
  fetch: '⇣',
  other: '◇',
};

/** Normalizes an ACP tool kind to one of the glyph buckets. */
export function normalizeToolKind(kind?: string | null): ToolKindName {
  const k = String(kind || '').toLowerCase();
  if (k === 'read' || k === 'edit' || k === 'execute' || k === 'search' || k === 'fetch') return k;
  if (k === 'delete' || k === 'move') return 'edit';
  return 'other';
}

export function toolKindGlyph(kind?: string | null): string {
  return GLYPHS[normalizeToolKind(kind)];
}

/** Collapses the middle of a string so both ends stay visible: `src/…/deep/dir`. */
export function middleEllipsize(text: string, max = 32): string {
  if (max < 5 || text.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

export interface SplitPath {
  dir: string; // includes trailing slash, may be ''
  base: string;
}

export function splitPath(filePath: string, maxDir = 28): SplitPath {
  // A trailing slash marks a directory token (`src/ui/`): keep it on the basename (#48).
  const trailing = filePath.length > 1 && filePath.endsWith('/') ? '/' : '';
  const body = trailing ? filePath.slice(0, -1) : filePath;
  const idx = body.lastIndexOf('/');
  if (idx < 0) return { dir: '', base: filePath };
  const base = `${body.slice(idx + 1)}${trailing}`;
  const dir = body.slice(0, idx);
  if (!dir) return { dir: '/', base };
  return { dir: `${middleEllipsize(dir, maxDir)}/`, base };
}

/** Character ranges covered by double-quoted spans (search patterns, commands). */
function quotedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = /"[^"]*"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

export interface TitleParts {
  pre: string;
  path: SplitPath | null;
  post: string;
}

/** Strips the active workspace root prefix from absolute paths in tool titles (#111). */
export function stripWorkspacePrefix(text: string, workspaceCwd?: string | null): string {
  if (!text || !workspaceCwd) return text;
  const cleanCwd = workspaceCwd.replace(/\/+$/, '');
  if (!cleanCwd) return text;
  const escaped = cleanCwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(^|[\\s\`'"(])${escaped}/`, 'g'), '$1');
}

/**
 * Finds the file path inside a tool title (e.g. `Read src/ui/App.tsx`) so it can be styled.
 * A token qualifies when it matches a known file (full path or basename) or looks like a path.
 */
export function splitToolTitle(title: string, files: string[] = [], workspaceCwd?: string | null): TitleParts {
  const normalizedTitle = stripWorkspacePrefix(title, workspaceCwd);
  const normalizedFiles = files.map((f) => stripWorkspacePrefix(f, workspaceCwd));
  const tokens = normalizedTitle.split(/(\s+)/);
  const bases = new Set(normalizedFiles.map((f) => f.slice(f.lastIndexOf('/') + 1)));
  const quoted = quotedRanges(normalizedTitle);
  let offset = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i];
    const start = offset;
    offset += raw.length;
    if (!raw || /^\s+$/.test(raw)) continue;
    // Tokens inside a quoted pattern (`Search "src/ui x"`) are never paths (#48).
    if (quoted.some(([a, b]) => start >= a && start < b)) continue;
    const token = raw.replace(/^[`'"(]+|[`'"),:;]+$/g, '');
    if (!token) continue;
    const base = token.slice(token.lastIndexOf('/') + 1);
    const known = normalizedFiles.includes(token) || (bases.has(base) && /\.[A-Za-z0-9]+$/.test(base));
    const looksLikePath = token.includes('/') && !/^https?:/.test(token) && token.length > 2;
    if (known || looksLikePath) {
      return {
        pre: tokens.slice(0, i).join(''),
        path: splitPath(token),
        post: raw.slice(raw.indexOf(token) + token.length) + tokens.slice(i + 1).join(''),
      };
    }
  }
  return { pre: normalizedTitle, path: null, post: '' };
}

/** `0.3s`, `4.2s`, `12s`, `1m 5s`. Returns '' when unknown. */
export function formatToolDuration(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 10_000) return `${(Math.max(ms, 100) / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Faint line above an agent reply: `Model · 4s`. Duration is omitted while streaming or unknown. */
export function turnAttribution(label: string, durationMs?: number | null, streaming?: boolean): string {
  const dur = streaming ? '' : formatToolDuration(durationMs);
  return dur ? `${label} · ${dur}` : label;
}

/** #79: live line above a streaming reply: `Model · 4.2s` (counts from the turn start). */
export function liveTurnAttribution(label: string, elapsedMs: number): string {
  const ms = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const dur = ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : formatToolDuration(ms);
  return `${label} · ${dur}`;
}

const SESSION_AGENTS: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
};

/** #79: compact `Agent · Model` label for history and recent-session rows. */
export function sessionMetaLabel(
  session: { agentId: string; modelId?: string | null },
  agentNames?: Record<string, string>,
): string {
  // #142: registered display names (e.g. custom agents) beat raw ids.
  const agent = SESSION_AGENTS[session.agentId] || agentNames?.[session.agentId] || session.agentId;
  const raw = (session.modelId || '').trim().split('/').pop() || '';
  if (!raw) return agent;
  const lower = raw.toLowerCase();
  const short =
    lower.includes('opus') ? 'Opus'
      : lower.includes('sonnet') ? 'Sonnet'
        : lower.includes('haiku') ? 'Haiku'
          : lower.includes('deepseek') ? 'DeepSeek'
            : lower.includes('gemini') ? 'Gemini'
              : raw.replace(/\[[^\]]*\]$/, '').replace(/:free$/i, '').slice(0, 18);
  return `${agent} · ${short}`;
}

// ---- Collapsed tool group summaries (#78) ----

/** Minimal shape a tool row exposes to the summary helpers. */
export interface ToolSummaryItem {
  title?: string;
  status?: string;
  toolKind?: string;
  files?: string[];
  output?: string;
  rawOutput?: unknown;
  rawInput?: Record<string, unknown> | null;
  input?: Record<string, unknown> | null;
}

/** Statuses that mean a tool call is actively executing. */
const RUNNING_STATUSES = new Set(['pending', 'in_progress', 'running']);

/** True while a tool call is actively executing (#78). */
export function isToolRunning(status?: string | null): boolean {
  return RUNNING_STATUSES.has(String(status || '').toLowerCase());
}

export function liveTailLines(output: string, max = 3): string[] {
  const lines: string[] = [];
  let end = output.length;
  while (end > 0 && lines.length < max) {
    const start = output.lastIndexOf('\n', end - 1) + 1;
    const line = output.slice(start, end).trimEnd();
    if (line) lines.push(line);
    end = start - 1;
  }
  return lines.reverse();
}

/** Verb shown for each normalized tool kind when no better title word applies. */
const KIND_VERBS: Record<ToolKindName, string> = {
  read: 'Read',
  edit: 'Edit',
  execute: 'Run',
  search: 'Search',
  fetch: 'Fetch',
  other: 'Tool',
};

/** Leading title words that map onto a verb, so `Bash npm test` reads as `npm test`. */
const TITLE_VERBS: Record<string, string> = {
  read: 'Read',
  view: 'Read',
  open: 'Read',
  cat: 'Read',
  edit: 'Edit',
  write: 'Edit',
  create: 'Edit',
  update: 'Edit',
  patch: 'Edit',
  apply_patch: 'Edit',
  multiedit: 'Edit',
  bash: 'Run',
  shell: 'Run',
  run: 'Run',
  execute: 'Run',
  command: 'Run',
  terminal: 'Run',
  grep: 'Search',
  glob: 'Search',
  search: 'Search',
  find: 'Search',
  webfetch: 'Fetch',
  fetch: 'Fetch',
  websearch: 'Search',
};

/** Leading title words that introduce a shell command rather than a file target. */
const COMMAND_VERBS = new Set(['bash', 'shell', 'run', 'execute', 'command', 'terminal', 'cmd']);

/** How many chips the collapsed preview shows before switching to `+N`. */
const GROUP_MAX_CHIPS = 2;
/** Character cap for a single preview chip. */
const GROUP_CHIP_MAX = 24;
/** Character cap for the whole preview tail. */
const GROUP_PREVIEW_MAX = 60;

function flattenTitle(text?: string): string {
  return String(text || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function baseName(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

/** The first word of a title, lowercased and stripped of punctuation. */
function leadingWord(title: string): string {
  const word = title.split(/\s+/)[0] || '';
  return word.replace(/[^A-Za-z0-9_.-]/g, '').toLowerCase();
}

/**
 * The most specific target of a tool call: a touched file, a path inside the
 * title, or a bare filename token. Returns '' when the title carries no target.
 */
export function toolTarget(item: ToolSummaryItem): string {
  const file = (item.files || []).find((f) => typeof f === 'string' && f.trim());
  if (file) return baseName(file.trim());
  const title = flattenTitle(item.title);
  if (!title) return '';
  const parts = splitToolTitle(title, item.files || []);
  if (parts.path) return parts.path.base;
  for (const token of title.split(/\s+/)) {
    const clean = token.replace(/^[`'"(]+|[`'"),:;]+$/g, '');
    if (/^[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]*$/.test(clean)) return clean;
  }
  return '';
}

/**
 * #170: OpenCode wraps MCP calls in a generic `execute` tool. Name the call by
 * what it did when its JSON output is a widget result or a tool lookup.
 */
const WIDGET_GUIDE_TOPICS = new Set(['jsxgraph', 'plotly', 'three', 'chartjs', 'mermaid', 'd3', 'katex', 'layout', 'bridge']);

function wrappedToolLabel(item: ToolSummaryItem): string {
  if (leadingWord(flattenTitle(item.title)) !== 'execute') return '';
  const raw = item.output ?? item.rawOutput;
  let data: unknown = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch {
      return '';
    }
  }
  if (!data || typeof data !== 'object') return '';
  const obj = data as Record<string, unknown>;
  if (typeof obj.id === 'string' && obj.id.startsWith('widget_') && typeof obj.mode === 'string' && typeof obj.title === 'string') {
    return `Render widget · ${flattenTitle(obj.title)}`;
  }
  // #173: widget_guide output is keyed by guide topic.
  const keys = Object.keys(obj);
  if (keys.length > 0 && keys.every((key) => WIDGET_GUIDE_TOPICS.has(key) && typeof obj[key] === 'string')) {
    return `Read widget guide · ${keys.join(', ')}`;
  }
  if (Array.isArray(obj.items) && obj.items.length > 0) {
    const first = obj.items[0] as Record<string, unknown> | null;
    if (first && typeof first.path === 'string' && first.path.startsWith('tools[')) return 'Look up tools';
  }
  return '';
}

/** The command a tool call runs, e.g. `npm test` out of `Bash npm test`. */
function commandTarget(title: string): string {
  if (!title) return '';
  if (!TITLE_VERBS[leadingWord(title)]) return title;
  const idx = title.indexOf(' ');
  if (idx < 0) return '';
  return title.slice(idx + 1).trim();
}

/**
 * Short, human label for a tool call: `Edit App.tsx` for file tools and
 * `Running: npm test` for shell commands (#78).
 */
export function toolCallLabel(item: ToolSummaryItem): string {
  const wrapped = wrappedToolLabel(item);
  if (wrapped) return wrapped;
  const kind = normalizeToolKind(item.toolKind);
  const title = flattenTitle(item.title);
  const word = leadingWord(title);
  if (kind === 'execute' || COMMAND_VERBS.has(word)) {
    const cmd = commandTarget(title);
    return cmd ? `Running: ${cmd}` : 'Running';
  }
  const target = toolTarget(item);
  const verb = TITLE_VERBS[word] || KIND_VERBS[kind];
  if (target) return `${verb} ${target}`;
  if (!title) return verb;
  if (title.split(/\s+/).length > 1) return middleEllipsize(title, 40);
  return title.split(/\s+/)[0] || verb;
}

/** Short chip identifying a tool call: a filename when known, else a label. */
export function toolCallChip(item: ToolSummaryItem): string {
  const wrapped = wrappedToolLabel(item);
  if (wrapped) return wrapped;
  const target = toolTarget(item);
  if (target) return target;
  const kind = normalizeToolKind(item.toolKind);
  const title = flattenTitle(item.title);
  const word = leadingWord(title);
  if (kind === 'execute' || COMMAND_VERBS.has(word)) {
    const cmd = commandTarget(title);
    // Chips only describe settled calls, so never fall back to a present-tense verb.
    return cmd || 'Command';
  }
  return toolCallLabel(item) || title || 'Tool';
}

/**
 * Collapsed summary for a group of tool calls (#78).
 *
 * While a tool is running the summary names it (`4 tools · Edit App.tsx`), so
 * the collapsed group still tells the user what is happening. When the group is
 * idle the summary previews the touched files or tool labels
 * (`4 tools · App.tsx, styles.css +2`), capped so long groups stay on one line.
 */
export function toolGroupSummary(items: ToolSummaryItem[]): string {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const count = list.length;
  const base = `${count} ${count === 1 ? 'tool' : 'tools'}`;
  if (count === 0) return base;

  const active = list.filter((item) => isToolRunning(item.status));
  const running = active.find((item) => toolTarget(item)) || active[0];
  if (running) return `${base} · ${toolCallLabel(running)}`;

  // #93: a settled group with failures leads with the failure, not a file preview.
  const failed = list.filter((item) => String(item.status || '').toLowerCase() === 'failed');
  if (failed.length > 0) {
    // #174: fold in the edited-file count that used to live in the detached
    // turn footer, which read as a stray caption under the reply.
    const edited = new Set<string>();
    for (const item of list) {
      if (normalizeToolKind(item.toolKind) === 'edit') {
        for (const path of item.files ?? []) edited.add(path);
      }
    }
    const editedSuffix = edited.size > 0 ? ` · ${edited.size} ${edited.size === 1 ? 'file' : 'files'} edited` : '';
    return `${base} · ${failed.length} failed: ${middleEllipsize(toolCallLabel(failed[0]), GROUP_PREVIEW_MAX)}${editedSuffix}`;
  }

  const counts = new Map<string, { chip: string; count: number }>();
  for (const item of list) {
    const chip = toolCallChip(item);
    if (!chip) continue;
    const key = chip.toLowerCase();
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { chip, count: 1 });
    }
  }
  const entries = Array.from(counts.values());
  if (entries.length === 0) return base;

  const shown = entries.slice(0, GROUP_MAX_CHIPS).map(({ chip, count: n }) => {
    const short = middleEllipsize(chip, GROUP_CHIP_MAX);
    return n > 1 ? `${short} (×${n})` : short;
  });
  const hidden = entries.length - shown.length;
  let preview = shown.join(', ');
  if (hidden > 0) preview += ` +${hidden}`;
  if (preview.length > GROUP_PREVIEW_MAX) {
    preview = `${preview.slice(0, GROUP_PREVIEW_MAX - 1).trimEnd()}…`;
  }
  return `${base} · ${preview}`;
}

function readLineRange(item: ToolSummaryItem): string {
  const raw = item.rawInput || item.input;
  if (raw && typeof raw === 'object') {
    const startRaw = raw.startLine ?? raw.StartLine;
    const endRaw = raw.endLine ?? raw.EndLine;
    if (typeof startRaw === 'number' && Number.isFinite(startRaw) && typeof endRaw === 'number' && Number.isFinite(endRaw)) {
      return `L${startRaw}–${endRaw}`;
    }
    const offset = raw.offset;
    const limit = raw.limit;
    if (typeof offset === 'number' && Number.isFinite(offset) && typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
      const start = offset > 0 ? offset : 1;
      return `L${start}–${start + limit - 1}`;
    }
  }
  const firstLine = String(item.output || '').split(/\r?\n/, 1)[0] || '';
  const m = firstLine.match(/\blines?\s+(\d+)\s*[-–]\s*(\d+)\b/i);
  if (m) return `L${m[1]}–${m[2]}`;
  return '';
}

const BARE_SEARCH_TITLES = new Set(['grep', 'search', 'find', 'glob']);

/**
 * #108/#111: some agents title file tools with a bare verb (`read`) and report the
 * file separately, or title search tools with a bare verb (`grep`) and put args in
 * `rawInput`. Enrich those titles and strip `workspaceCwd` from paths.
 */
export function toolDisplayTitle(item: ToolSummaryItem, workspaceCwd?: string | null): string {
  const wrapped = wrappedToolLabel(item);
  if (wrapped) return wrapped;
  let title = item.title || '';
  const flat = flattenTitle(title);
  const verb = TITLE_VERBS[leadingWord(flat)];
  const kind = normalizeToolKind(item.toolKind);

  // #111: enrich bare search/grep titles from rawInput/input.
  if (BARE_SEARCH_TITLES.has(flat.toLowerCase())) {
    const raw = item.rawInput || item.input;
    if (raw && typeof raw === 'object') {
      const pattern = typeof raw.pattern === 'string' ? raw.pattern.trim() : typeof raw.query === 'string' ? raw.query.trim() : '';
      const rawPath = typeof raw.path === 'string' ? raw.path.trim() : typeof raw.include === 'string' ? raw.include.trim() : '';
      const cleanPath = rawPath ? stripWorkspacePrefix(rawPath, workspaceCwd) : '';
      if (pattern && cleanPath) title = `${flat} "${pattern}" in ${cleanPath}`;
      else if (pattern) title = `${flat} "${pattern}"`;
      else if (cleanPath) title = `${flat} in ${cleanPath}`;
    }
  }

  const file = (item.files || []).find((f) => typeof f === 'string' && f.trim());
  if (file && BARE_SEARCH_TITLES.has(title.trim().toLowerCase())) title += ` in ${file}`;
  const fileTool = verb === 'Read' || verb === 'Edit' || (!verb && (kind === 'read' || kind === 'edit'));
  if (file && fileTool && !splitToolTitle(title, item.files || [], workspaceCwd).path) {
    title = `${title || 'Tool call'} ${file.trim()}`;
  }

  const isRead = verb === 'Read' || (!verb && kind === 'read');
  if (isRead) {
    const range = readLineRange(item);
    if (range && !/\bL\d+[–-]\d+\b/.test(title)) {
      title = `${title} ${range}`;
    }
  }

  if (kind === 'search' || BARE_SEARCH_TITLES.has(leadingWord(flat))) {
    const count = item.output?.match(/^\s*(?:found\s+)?(\d+)\s+match(?:es)?\b/i)?.[1];
    if (count && !/\b\d+ match(?:es)?\b/i.test(title)) {
      title += ` · ${count} ${count === '1' ? 'match' : 'matches'}`;
    }
  }
  return stripWorkspacePrefix(title, workspaceCwd);
}

/** Longest non-path tool title shown on one row before the middle is elided (#96). */
export const TOOL_TITLE_MAX = 52;

/**
 * #96: keep both ends of a long tool title (`Search "turn.accept…rc/server/dir"`)
 * instead of letting CSS cut the tail, and flatten line breaks to stay on one row.
 */
export function clampToolTitle(text: string, max = TOOL_TITLE_MAX): string {
  return middleEllipsize(String(text ?? '').replace(/[\r\n]+/g, ' '), max);
}

/** One-line peek at a collapsed thought: first non-empty line, markdown emphasis stripped (#96). */
export function thoughtPreview(text: string | null | undefined, max = 60): string {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!line) return '';
  if (line.length <= max) return line;
  // #174: ellipsize at a word boundary when one is near the cut, not mid-word.
  const cut = line.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const head = lastSpace >= Math.floor(max * 0.6) ? cut.slice(0, lastSpace) : cut.trimEnd();
  return `${head}…`;
}

export const BRIEF_THOUGHT_MAX = 160;

/**
 * #164: a finished thought short enough to read in one line ("Three files. Read
 * them all."). Models like DeepSeek emit these between tool calls; they render
 * as a quiet line instead of a card with a meaningless "Thought for 1s".
 * Returns the cleaned line, or '' when the thought needs the full card.
 */
export function briefThoughtText(text: string | null | undefined): string {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length !== 1 || lines[0].length > BRIEF_THOUGHT_MAX) return '';
  return lines[0];
}

/** #147: "just now" / "5m ago" / "3h ago" / "2d ago", then a short date after a week. */
export function formatTimeAgo(ts: number, now = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 45) return 'just now';
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  if (sec < 7 * 86400) return `${Math.floor(sec / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function runStatus(items: readonly TranscriptItem[], isStreaming: boolean, awaitingApproval = false) {
  if (!isStreaming) return null;

  let steps = 0;
  let replyStarted = false;
  let runningTool: TranscriptItem | undefined;
  let lastWork: TranscriptItem | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === 'user') break;
    if (item.kind === 'assistant' && item.text) replyStarted = true;
    if (item.kind === 'tool') {
      steps++;
      if (!runningTool && isToolRunning(item.status)) runningTool = item;
    }
    if (item.kind === 'tool' || item.kind === 'thought' || item.kind === 'permission') {
      lastWork ??= item;
    }
  }
  // #174: while a permission decision is pending the turn is blocked on the
  // user, not working.
  const step = awaitingApproval ? 'Waiting for your approval'
    : runningTool ? toolDisplayTitle(runningTool)
      : lastWork?.kind === 'thought' && lastWork.streaming ? 'Thinking'
        : replyStarted ? 'Writing reply' : 'Working';
  return { step, steps };
}
