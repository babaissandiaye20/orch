/** orch connect : trouve les CLI, teste leur connexion, laisse choisir les modèles. */
import { createInterface } from 'node:readline/promises';
import { ADAPTERS } from './adapters.js';
import { configPath, hasConfig, loadConfig, saveConfig } from './config.js';
import { LANGUAGES, setLanguage, t, type Language } from './i18n.js';
import { jevAvailable } from './jev.js';
import { installed, probe } from './runner.js';
import { knownClis } from './clis.js';
import { ROLES, type Cli, type Role } from './types.js';

export async function connect(): Promise<number> {
  const config = loadConfig();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  if (!hasConfig()) {
    const answer = (await rl.question(`Language / Langue (${Object.keys(LANGUAGES).join(', ')}) [en] `)).trim().toLowerCase();
    if (answer in LANGUAGES) config.language = answer as Language;
    setLanguage(config.language);
  }
  const present = knownClis().filter(installed);
  for (const cli of present) config.models[cli] ??= ['default', 'default', 'default'];
  console.log(t().testing);
  const states = new Map(await Promise.all(present.map(async cli => [cli, await probe({ cli, model: config.models[cli][0] })] as const)));
  const enabled: Cli[] = [];
  try {
    // Seules les IA installées sur cette machine sont proposées. Sans aucune, on dit comment en installer une.
    if (!present.length) for (const cli of knownClis()) {
      const { install } = ADAPTERS[cli];
      if (install.unix) console.log(t().missing(cli, process.platform === 'win32' ? install.windows : install.unix));
    }
    for (const cli of present) {
      const { login } = ADAPTERS[cli], state = states.get(cli)!;
      const { ok } = state;
      console.log(ok ? t().connected(cli) : t().problem(cli, state.error, login));
      const answer = (await rl.question(t().use(cli, ok))).trim().toLowerCase();
      if (!(answer ? /^[oy]/.test(answer) : ok)) { config.declined = [...new Set([...config.declined, cli])]; continue; }
      config.declined = config.declined.filter(c => c !== cli);
      for (const role of Object.keys(ROLES) as Role[]) if (!config.order[role].includes(cli)) config.order[role] = [...config.order[role], cli];
      enabled.push(cli);
      const current = config.models[cli];
      const line = (await rl.question(t().modelsAre(t().levels.map((l, i) => `${l} = ${current[i]}`).join(', ')))).trim();
      const names = line.split(/\s+/).filter(Boolean);
      if (names.length === 3) config.models[cli] = names as [string, string, string];
      else if (names.length) console.log(t().need3);
    }
    if (!enabled.length) { console.log(t().nothingConnected); return 1; }
  } finally { rl.close(); }
  saveConfig({ ...config, enabled });
  console.log(t().done(enabled.join(', '), configPath()));
  if (!jevAvailable()) console.log(t().noJev);
  return 0;
}
