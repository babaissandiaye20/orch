/** Preuve par l'écran : ouvre la page modifiée dans Chromium sans fenêtre, relève les erreurs et prend une photo. */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createSite, type Server } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, sep } from 'node:path';
import { sync as which } from './which.js';
import { HOME } from './config.js';
import { kill, running } from './runner.js';

export interface Seen { url: string; errors: string[]; notes: string[]; photo?: string }
export const PHOTOS = join(HOME, 'captures');
const VISUAL = /\.(html?|css|s[ac]ss|less|[jt]sx|vue|svelte|astro)$|\.component\.ts$/i;
const SERVERS = ['vite', 'next', 'nuxt', '@angular/cli', '@angular/build', 'react-scripts', 'astro', '@sveltejs/kit'];
const windows = process.platform === 'win32';

/** Google Chrome d'abord : le Chromium « snap » n'a pas accès aux dossiers temporaires ni cachés. */
export function chrome(): string | undefined {
  const fixed = process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
    : windows ? [`${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`, `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`] : [];
  return fixed.find(p => existsSync(p)) ?? ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'].map(c => which(c)).find(Boolean);
}

/** Quoi ouvrir : le serveur de développement du projet touché, sinon une page HTML simple. */
export function target(cwd: string, files: string[]): { dir: string; script: string } | { dir: string; node: string } | { page: string } | null {
  const visual = files.filter(f => VISUAL.test(f));
  if (!visual.length) return null;
  let plain: string | undefined;
  for (let dir = dirname(join(cwd, visual[0]!)); dir.startsWith(cwd); dir = dirname(dir)) {
    try {
      const { scripts = {}, dependencies = {}, devDependencies = {} } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const script = ['dev', 'start'].find(s => scripts[s]);
      if (script && existsSync(join(dir, 'node_modules')) && SERVERS.some(s => s in dependencies || s in devDependencies)) return { dir, script };
      // Un serveur Node sans dépendance démarre sans rien installer. Les autres ne sont pas lancés : ils peuvent toucher une vraie base.
      if (script) { const node = /^node\s+(?:--\S+\s+)*([\w./-]+\.[cm]?js)$/.exec(scripts[script])?.[1]; return node && !Object.keys(dependencies).length ? { dir, node } : null; }
    } catch { if (existsSync(join(dir, 'server.js'))) return { dir, node: 'server.js' }; }
    // Gardée sous la main : un serveur plus haut dans le projet passe devant.
    if (existsSync(join(dir, 'index.html')) && !existsSync(join(dir, 'package.json'))) plain ??= join(dir, 'index.html');
  }
  if (plain) return { page: plain };
  const page = visual.find(f => /\.html?$/i.test(f) && existsSync(join(cwd, f)));
  return page ? { page: join(cwd, page) } : null;
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2' };
/** Sert un dossier : ouverte en « file:// », une page perd ses modules et ses adresses qui commencent par « / ». */
const site = (root: string) => createSite((request, answer) => {
  try {
    const path = join(root, decodeURIComponent(new URL(request.url!, 'http://localhost').pathname));
    if (!path.startsWith(root + sep)) throw new Error('outside');
    const body = readFileSync(path);
    answer.writeHead(200, { 'content-type': TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream' }).end(body);
  } catch { answer.writeHead(404).end(); }
});

const freePort = () => new Promise<number>((ok, no) => { const s = createServer(); s.once('error', no); s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => ok(port)); }); });
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

/** null = rien à regarder, ou pas de navigateur. */
export async function look(cwd: string, files: string[], signal: AbortSignal): Promise<Seen | null> {
  const what = target(cwd, files), browser = what && chrome();
  if (!what || !browser) return null;
  const started: ReturnType<typeof spawn>[] = [], profile = mkdtempSync(join(tmpdir(), 'orch-chrome-'));
  const launch = (command: string, args: string[], dir: string, env = {}) => {
    const child = spawn(command, args, { cwd: dir, detached: !windows, shell: windows && command === 'npm', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.on('error', () => {});
    started.push(child); running.add(child);
    return child;
  };
  const stop = () => started.forEach(c => kill(c, 'SIGKILL'));
  signal.addEventListener('abort', stop, { once: true });
  let socket: WebSocket | undefined, pages: Server | undefined, copy: string | undefined;
  try {
    let url: string;
    if ('page' in what) {
      const port = await freePort();
      pages = site(dirname(what.page));
      await new Promise<void>(ok => pages!.listen(port, '127.0.0.1', ok));
      url = `http://127.0.0.1:${port}/${encodeURIComponent(basename(what.page))}`;
    }
    else {
      const port = await freePort();
      url = `http://localhost:${port}/`;
      let said = '';
      // Dans une copie : la base que ce serveur crée ne doit pas entrer dans le travail de l'agent.
      if ('node' in what) { copy = mkdtempSync(join(tmpdir(), 'orch-site-')); cpSync(what.dir, copy, { recursive: true, filter: p => !/[\\/](node_modules|\.git)$/.test(p) }); }
      const name = 'node' in what ? `node ${what.node}` : `npm run ${what.script}`;
      const server = launch('node' in what ? process.execPath : 'npm', 'node' in what ? [what.node] : ['run', what.script, '--', '--port', String(port)], copy ?? ('dir' in what ? what.dir : cwd), { PORT: String(port), BROWSER: 'none', CI: '1', NG_CLI_ANALYTICS: 'false' });
      for (const out of [server.stdout!, server.stderr!]) out.on('data', d => { said = (said + d).slice(-3000); });
      for (const end = Date.now() + (copy ? 20_000 : 150_000); ;) {
        if (signal.aborted) return null;
        if (await fetch(url, { signal: AbortSignal.timeout(20_000) }).then(r => r.status < 500, () => false)) break;
        if (server.exitCode !== null || Date.now() > end) return { url, errors: [], notes: [`${name}: ${said.trim().slice(-600) || 'no answer'}`] };
        await pause(1000);
      }
    }
    const child = launch(browser, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-extensions', '--mute-audio', '--window-size=1280,900', 'about:blank'], profile);
    const endpoint = await new Promise<string>((ok, no) => {
      let said = '';
      const late = setTimeout(() => no(new Error('the browser did not start')), 25_000);
      child.stderr!.on('data', d => { said += d; const m = /ws:\/\/([^/\s]+)\//.exec(said); if (m) { clearTimeout(late); ok(m[1]!); } });
      child.on('close', () => { clearTimeout(late); no(new Error(said.trim().slice(-300) || 'the browser stopped')); });
    });
    const tab = (await (await fetch(`http://${endpoint}/json/list`)).json() as any[]).find(p => p.type === 'page');
    const ws = socket = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no link to the browser')); });
    const errors = new Set<string>(), notes = new Set<string>(), waiting = new Map<number, (r: any) => void>(), asked = new Map<string, string>(), origin = new URL(url).origin;
    let id = 0, loaded = false;
    const send = (method: string, params = {}) => new Promise<any>(ok => {
      const mine = ++id, late = setTimeout(() => { waiting.delete(mine); ok(undefined); }, 15_000);
      waiting.set(mine, r => { clearTimeout(late); ok(r); });
      ws.send(JSON.stringify({ id: mine, method, params }));
    });
    /** Un fichier de la page elle-même, pas un serveur extérieur qui peut être éteint. */
    const own = (address: string) => address.startsWith(origin);
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(String(data)), p = m.params;
      if (m.id) { waiting.get(m.id)?.(m.result); waiting.delete(m.id); }
      else if (m.method === 'Page.loadEventFired') loaded = true;
      else if (m.method === 'Runtime.exceptionThrown') errors.add((p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).slice(0, 500));
      else if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error') notes.add(`console: ${p.args.map((a: any) => a.value ?? a.description ?? '').join(' ').slice(0, 300)}`);
      else if (m.method === 'Network.requestWillBeSent') asked.set(p.requestId, p.request.url);
      else if (m.method === 'Network.responseReceived' && p.response.status >= 400) (own(p.response.url) && /Script|Stylesheet|Document|Image/.test(p.type) && !/favicon/.test(p.response.url) ? errors : notes).add(`${p.response.status} ${p.response.url}`);
      else if (m.method === 'Network.loadingFailed' && !p.canceled) { const u = asked.get(p.requestId) ?? ''; (own(u) && !/favicon/.test(u) ? errors : notes).add(`${p.errorText} ${u}`); }
    };
    await Promise.all(['Runtime', 'Network', 'Page'].map(d => send(`${d}.enable`)));
    await send('Page.navigate', { url });
    for (let i = 0; i < 40 && !loaded && !signal.aborted; i++) await pause(500);
    await pause(2000); // le temps que l'application s'affiche
    const shown = await send('Runtime.evaluate', { returnByValue: true, expression: `document.body ? document.body.innerText.trim().length + document.querySelectorAll('img,svg,canvas,video,input,button').length : 0` });
    if (shown?.result?.value === 0) errors.add('the page is blank');
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    let photo: string | undefined;
    if (shot?.data) { mkdirSync(PHOTOS, { recursive: true, mode: 0o700 }); photo = join(PHOTOS, `${Date.now()}-${basename(cwd)}.png`); writeFileSync(photo, Buffer.from(shot.data, 'base64'), { mode: 0o600 }); }
    return signal.aborted ? null : { url, errors: [...errors].slice(0, 10), notes: [...notes].slice(0, 10), ...(photo && { photo }) };
  } catch (e) {
    return { url: '', errors: [], notes: [(e as Error).message] };
  } finally {
    socket?.close();
    pages?.closeAllConnections();
    pages?.close();
    signal.removeEventListener('abort', stop);
    stop();
    started.forEach(c => running.delete(c));
    await pause(300);
    if (copy) try { rmSync(copy, { recursive: true, force: true, maxRetries: 3 }); } catch { /* encore ouvert */ }
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch { /* le navigateur finit d'écrire */ }
  }
}
