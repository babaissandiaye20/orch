/** Commandes /xxx de l'interface. Leur aide est dans i18n.ts. */
import { t, type Texts } from './i18n.js';

export type CommandName = keyof Texts['commands'];
export const COMMANDS = () => Object.entries(t().commands) as [CommandName, string][];

export const matching = (text: string) =>
  text.startsWith('/') && !text.includes(' ') ? COMMANDS().filter(([name]) => name.startsWith(text.slice(1))) : [];

export function parseCommand(text: string): { name: CommandName; value: string } | null {
  const [, word = '', value = ''] = /^\/(\S*)\s*([\s\S]*)$/.exec(text) ?? [];
  const close = matching(`/${word}`);
  const found = COMMANDS().find(([name]) => name === word) ?? (close.length === 1 ? close[0] : undefined);
  return found ? { name: found[0], value: value.trim() } : null;
}
