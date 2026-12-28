/** Son quand un agent attend une réponse : le fichier choisi par l'utilisateur (config « sound »), sinon le bip du terminal. */
import { spawn } from 'cross-spawn';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** Lecteurs essayés dans l'ordre, sans shell. Sous Windows le chemin passe par une variable d'environnement, jamais dans le texte du script. */
const PLAYERS: [string, string[]][] = process.platform === 'darwin' ? [['afplay', []]]
  : process.platform === 'win32' ? [['powershell', ['-NoProfile', '-Command', '(New-Object Media.SoundPlayer $env:ORCH_SOUND).PlaySync()']]]
  : [['pw-play', []], ['paplay', []], ['ffplay', ['-nodisp', '-autoexit', '-loglevel', 'quiet']], ['aplay', ['-q']]];

export function ring(file?: string): void {
  if (!file || !existsSync(file)) { process.stdout.write('\x07'); return; }
  const path = resolve(file); // absolu : un nom commençant par « - » ne passe pas pour une option
  const tryPlayer = (i: number): void => {
    const player = PLAYERS[i];
    if (!player) { process.stdout.write('\x07'); return; }
    const args = process.platform === 'win32' ? player[1] : [...player[1], path];
    const child = spawn(player[0], args, { stdio: 'ignore', detached: true, env: { ...process.env, ORCH_SOUND: path } });
    child.on('error', () => tryPlayer(i + 1)); // lecteur absent : le suivant
    child.unref();
  };
  tryPlayer(0);
}
