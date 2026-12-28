/** Son quand un agent attend une réponse : le fichier choisi par l'utilisateur (config « sound »), sinon le bip du terminal. */
import { spawn } from 'cross-spawn';
import { existsSync } from 'node:fs';

/** Lecteurs essayés dans l'ordre ; le fichier est passé tel quel, sans shell. */
const PLAYERS: [string, string[]][] = process.platform === 'darwin' ? [['afplay', []]]
  : process.platform === 'win32' ? [['powershell', ['-NoProfile', '-Command', '(New-Object Media.SoundPlayer $args[0]).PlaySync()']]]
  : [['pw-play', []], ['paplay', []], ['ffplay', ['-nodisp', '-autoexit', '-loglevel', 'quiet']], ['aplay', ['-q']]];

export function ring(file?: string): void {
  if (!file || !existsSync(file)) { process.stdout.write('\x07'); return; }
  const tryPlayer = (i: number): void => {
    const player = PLAYERS[i];
    if (!player) { process.stdout.write('\x07'); return; }
    const child = spawn(player[0], [...player[1], file], { stdio: 'ignore', detached: true });
    child.on('error', () => tryPlayer(i + 1)); // lecteur absent : le suivant
    child.unref();
  };
  tryPlayer(0);
}
