import type { SlashCommand } from './types';

/** #157: local slash commands intercepted by App (never forwarded to the agent). */
export const LOCAL_WIDGET_COMMANDS: SlashCommand[] = [
  {
    name: 'widgets',
    description: 'Toggle Generative UI widgets for this workspace',
    inputHint: '[on|off|status]',
  },
  {
    name: 'genui',
    description: 'Toggle Generative UI widgets for this workspace',
    inputHint: '[on|off|status]',
  },
];

export type LocalWidgetAction = 'toggle' | 'on' | 'off' | 'status';

/**
 * Parse a standalone `/widgets` or `/genui` command (optionally `on`, `off`,
 * or `status`). Anything else — prompts merely mentioning the words, other
 * slash commands, unknown arguments — returns null so it flows to the agent.
 */
export function parseLocalWidgetCommand(input: string): { action: LocalWidgetAction } | null {
  if (typeof input !== 'string') return null;
  const match = input.trim().match(/^\/(widgets|genui)(?:\s+(on|off|status))?$/i);
  if (!match) return null;
  const arg = match[2]?.toLowerCase();
  if (arg === 'on' || arg === 'off' || arg === 'status') return { action: arg };
  return { action: 'toggle' };
}

/**
 * Prepend the per-tab widget context to the outgoing prompt. Null/empty
 * context returns the prompt unchanged; the user's typed text is never
 * mutated before send (the chip state lives outside the textarea).
 */
export function formatPromptWithWidgetContext(prompt: string, widgetContext?: string | null): string {
  if (!widgetContext || !widgetContext.trim()) return prompt;
  return `[Widget context]\n${widgetContext}\n\n${prompt}`;
}
