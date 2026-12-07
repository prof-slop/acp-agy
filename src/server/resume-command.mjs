/**
 * #101: Shell-safe native TUI resume command builder for supported ACP agents.
 */

const SAFE_SHELL_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/;

export function shellQuoteArg(value) {
  const str = String(value);
  if (SAFE_SHELL_TOKEN.test(str)) return str;
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

/**
 * Return the native CLI command to resume `acpSessionId` in a terminal TUI,
 * or `null` when the agent is unsupported or the session ID is empty/unsafe.
 */
export function buildResumeCommand(agentId, acpSessionId) {
  const id = typeof acpSessionId === 'string' ? acpSessionId.trim() : '';
  if (!id || /[\0\r\n]/.test(id)) return null;
  const quoted = shellQuoteArg(id);
  switch (agentId) {
    case 'claude':
      return `claude --resume ${quoted}`;
    case 'codex':
      return `codex resume ${quoted}`;
    case 'opencode':
      return `opencode -s ${quoted}`;
    case 'agy':
      return `agy --conversation ${quoted}`;
    case 'gemini':
      return `gemini --resume ${quoted}`;
    default:
      return null;
  }
}
