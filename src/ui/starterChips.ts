import type { SlashCommand } from './types';

export interface StarterChip {
  /** Visible chip label. */
  label: string;
  /** Text inserted into the composer (never auto-sent). */
  text: string;
  /** Tooltip / accessible description. */
  hint?: string;
}

export const FALLBACK_STARTERS: StarterChip[] = [
  { label: 'Explain this repo', text: 'Explain this repo' },
  { label: 'Review current diff', text: 'Review current diff' },
];

/** Up to 3 chips: advertised slash commands first, padded with generic prompts to at least 2. */
export function buildStarterChips(commands: SlashCommand[] | undefined | null): StarterChip[] {
  const chips: StarterChip[] = (commands || [])
    .filter((c) => c && c.name)
    .slice(0, 3)
    .map((c) => ({ label: `/${c.name}`, text: `/${c.name} `, hint: c.description }));
  for (const fb of FALLBACK_STARTERS) {
    if (chips.length >= 2) break;
    chips.push(fb);
  }
  return chips;
}
