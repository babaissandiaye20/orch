/** Preuves réelles : compiler, et lancer les tests à la demande, sans croire l'agent sur parole. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { kill, running } from './runner.js';

const windows = process.platform === 'win32';
const script = (cwd: string, name: string): string | undefined => {
  try { return JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).scripts?.[name]; } catch { return undefined; }
};
const wrapper = (cwd: string, file: string, otherwise: string) =>
  windows ? (existsSync(join(cwd, `${file}.cmd`)) ? `${file}.cmd` : existsSync(join(cwd, `${file}.bat`)) ? `${file}.bat` : otherwise) : existsSync(join(cwd, file)) ? `sh ./${file}` : otherwise;
const has = (cwd: string, ...names: string[]) => names.some(n => existsSync(join(cwd, n)));

/** Compilation seule : aucun test, donc aucune base de données touchée. */
export function buildCommand(cwd: string): string | undefined {
  if (has(cwd, 'pom.xml')) return `${wrapper(cwd, 'mvnw', 'mvn')} -q -DskipTests test-compile`;
  if (has(cwd, 'build.gradle', 'build.gradle.kts')) return `${wrapper(cwd, 'gradlew', 'gradle')} -q testClasses`;
  if (has(cwd, 'Cargo.toml')) return 'cargo check -q';
  if (has(cwd, 'go.mod')) return 'go build ./...';
  if (!has(cwd, 'node_modules')) return undefined;
  for (const name of ['typecheck', 'build']) if (script(cwd, name)) return `npm run ${name}`;
  return has(cwd, 'tsconfig.json') && has(cwd, 'node_modules/typescript') ? 'npx --no-install tsc --noEmit' : undefined;
}

/** Les tests peuvent toucher une vraie base : seul l'utilisateur les lance, depuis l'écran d'approbation. */
export function testCommand(cwd: string): string | undefined {
  const own = script(cwd, 'test');
  if (own && !own.includes('no test specified')) return 'npm test';
  if (has(cwd, 'pom.xml')) return `${wrapper(cwd, 'mvnw', 'mvn')} -q test`;
  if (has(cwd, 'build.gradle', 'build.gradle.kts')) return `${wrapper(cwd, 'gradlew', 'gradle')} -q test`;
  if (has(cwd, 'Cargo.toml')) return 'cargo test -q';
  if (has(cwd, 'go.mod')) return 'go test ./...';
  if (has(cwd, 'pytest.ini', 'conftest.py')) return 'python3 -m pytest -q';
  const js = (dir: string) => { try { return readdirSync(dir).some(f => /\.test\.[cm]?js$/.test(f)); } catch { return false; } };
  return js(cwd) || js(join(cwd, 'test')) ? 'node --test' : undefined;
}

/** `ok` null : la commande n'a pas pu donner de réponse (outil absent, trop long). */
export interface Check { command: string; ok: boolean | null; output: string }

export const check = (command: string, cwd: string, signal: AbortSignal, timeoutMs = 300_000, env: Record<string, string> = {}): Promise<Check> => new Promise(resolve => {
  let output = '', late = false;
  const child = spawn(command, { cwd, shell: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', ...env } });
  running.add(child);
  const add = (chunk: Buffer) => { output = (output + chunk).slice(-6000); };
  child.stdout.on('data', add);
  child.stderr.on('data', add);
  const stop = () => kill(child, 'SIGKILL');
  const timer = setTimeout(() => { late = true; stop(); }, timeoutMs);
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const finish = (code: number | null) => {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    running.delete(child);
    resolve({ command, ok: late || signal.aborted || code === null || code === 127 || code === 126 ? null : code === 0, output: output.trim() });
  };
  child.on('error', e => { output += e.message; finish(127); });
  child.on('close', finish);
});
