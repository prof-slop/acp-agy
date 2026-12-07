import { execFile } from 'node:child_process';

const AGY_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Validate an Antigravity CLI conversation/session ID before passing it to `agy`.
 */
export function isValidAgySessionId(acpSessionId) {
  return typeof acpSessionId === 'string' && AGY_SESSION_ID_RE.test(acpSessionId);
}

/**
 * Remove a lingering Antigravity CLI conversation (`agy conversations clean -y <id>`)
 * without invoking a shell.
 */
export function cleanAgyConversation(acpSessionId, { agentRegistry, execFileFn = execFile } = {}) {
  if (!isValidAgySessionId(acpSessionId)) {
    return Promise.reject(new Error(`Invalid agy session ID: ${String(acpSessionId)}`));
  }
  const bin = agentRegistry?.getAgent?.('agy')?.resolvedPath || 'agy';
  return new Promise((resolve, reject) => {
    execFileFn(bin, ['conversations', 'clean', '-y', acpSessionId], { timeout: 10_000 }, (err, _stdout, stderr) => {
      if (err) {
        const detail = typeof stderr === 'string' && stderr.trim() ? stderr.trim() : err.message;
        reject(new Error(detail || 'agy conversations clean failed'));
        return;
      }
      resolve({ ok: true });
    });
  });
}
