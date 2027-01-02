/**
 * Où est un programme, et comment le lancer.
 * Windows cherche d'abord dans le dossier courant : un projet téléchargé qui contient « claude.cmd » ou « git.exe » serait lancé à la place
 * du vrai. Ici, seuls les dossiers du PATH comptent.
 */
import { spawn as cross } from 'cross-spawn';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative } from 'node:path';

const windows = process.platform === 'win32';
const within = (dir: string, path: string) => { const r = relative(dir, path); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); };

/** Chemin d'une commande, ou undefined. */
export function sync(command: string, { path = process.env.PATH ?? '', cwd = process.cwd(), endings = windows ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : [''] } = {}): string | undefined {
  for (const raw of path.split(delimiter)) {
    const dir = raw.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(dir) || (windows && within(cwd, dir))) continue;
    for (const end of windows && /\.\w+$/.test(command) ? ['', ...endings] : endings) {
      const file = join(dir, command + end);
      try { if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return file; } } catch { /* dossier suivant */ }
    }
  }
  return undefined;
}

const git = sync('git');
/** Chemin complet de git, trouvé au démarrage. */
export const GIT = git ?? (windows ? 'C:\\orch\\git-not-found.exe' : 'git');

/** Comme spawn, mais jamais un programme posé dans le projet. */
export const spawn = (command: string, args: string[], options: SpawnOptions): ChildProcess =>
  cross(!windows || isAbsolute(command) ? command : sync(command) ?? join('C:\\orch', `${command}-not-found.exe`), args, options);
