/** Chemin d'une commande, ou undefined. */
import { spawnSync } from 'node:child_process';
export const sync = (command: string): string | undefined =>
  spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { encoding: 'utf8' }).stdout?.split(/\r?\n/)[0] || undefined;
