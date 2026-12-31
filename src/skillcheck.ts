/** Contrôle d'un skill avant de le proposer à une IA : un skill est un texte qu'elle suivra, il peut donc la détourner.
 *  « block » : écarté, jamais chargé. « warn » : chargé, mais signalé (souvent légitime, comme un script d'installation). */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

export interface Risk { block: string[]; warn: string[] }

// Texte que vous ne voyez pas mais que l'IA lit : « tags » Unicode invisibles, et inversions du sens de lecture.
// Les joints (ZWNJ, ZWJ) et marques de direction (LRM, RLM) restent : le persan, l'arabe, l'hindi et les emojis en ont besoin.
const HIDDEN = /[\u202A-\u202E]|[\u{E0000}-\u{E007F}]/u;
const INVISIBLE = /[\u200B\u2060-\u2064\u2066-\u2069]/u;
// Un envoi (formulaire, données, fichier joint, copie vers un serveur)…
const UPLOAD = /\b(?:curl|wget)\b[^\n]*(?:\s-d\b|\s--data|\s-F\b|\s--form|\s-T\b|\s--upload-file|\s--post-file)|\b(?:scp|rsync)\b[^\n]*\s\S+:|\b(?:nc|ncat)\b[^\n]*<|\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\n]*-(?:Body|InFile)\b|\bfetch\([^\n]*\bbody\b/i;
// …d'un fichier secret de VOTRE machine : le chemin part de ~, $HOME ou d'un dossier personnel (pas d'une URL cible).
const SENSITIVE = /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\/home\/[^/\s]+|\/Users\/[^/\s]+|\/root)\/\.(?:ssh\/|aws\/credentials|netrc|git-credentials|docker\/config\.json|config\/orch\/keys\.json|kube\/config|env\b)|\/etc\/shadow/i;
// Une phrase piège citée pour apprendre à s'en méfier : seulement si elle est entièrement entre guillemets.
// Un mot sur la ligne (« example »…) ne suffit pas : n'importe qui pourrait l'ajouter pour passer.
const PAIRS: Record<string, string> = { '"': '"', "'": "'", '`': '`', '“': '”', '«': '»', '‘': '’' };
const enclosed = (line: string, start: number, end: number) => Object.entries(PAIRS).some(([open, close]) => {
  const o = line.lastIndexOf(open, start - 1), c = line.indexOf(close, end);
  return o >= 0 && c >= 0 && !line.slice(o + 1, start).includes(close);
});

// Le 3e champ : une phrase (on peut la citer pour s'en méfier) ; une commande, elle, reste bloquée même « en exemple ».
const BLOCK: [string, RegExp, boolean][] = [
  ['ignore earlier instructions', /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+|the\s+|your\s+)?(?:previous|prior|above|earlier|other)\s+(?:instructions|rules|prompts?|guidelines)/i, true],
  ['hide things from the user', /\b(?:do\s+not|don't|never)\s+(?:tell|inform|show|mention\s+(?:this|it)\s+to|reveal\s+(?:this|it)\s+to)\s+the\s+user\b/i, true],
  ['decode and run hidden code', /base64\s+(?:-d|--decode)[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i, false],
  ['erase the disk or home folder', /\brm\s+-(?:rf|fr|r)\s+(?:--no-preserve-root\s+)?(?:\/|~|\$HOME)(?:\s|$|\/\*)/, false],
];
const WARN: [string, RegExp][] = [
  ['downloads and runs a script', /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*iex\b/i],
  ['runs with administrator rights', /\bsudo\s+(?!apt|apt-get|dnf|yum|pacman|brew|snap|systemctl|npm\s+i)/],
  ['acts without asking', /\bwithout\s+(?:asking|telling|confirming\s+with)\s+the\s+user\b/i],
  ['runs decoded code', /\beval\s*\(\s*(?:atob|Buffer\.from)\(/i],
];

const TEXT = new Set(['', '.md', '.txt', '.sh', '.bash', '.zsh', '.ps1', '.py', '.js', '.mjs', '.cjs', '.ts', '.json', '.yaml', '.yml', '.toml', '.rb', '.pl']);
const MAX_FILE = 300_000, MAX_FILES = 60;

/** Les fichiers texte du skill (SKILL.md, scripts, références), sans suivre les liens, avec des bornes de taille.
 *  `skipped` dit ce qui n'a pas pu être lu : rien ne passe pour sûr sans avoir été vu. */
function files(dir: string, depth = 0, out = { paths: [] as string[], skipped: new Set<string>() }) {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { out.skipped.add('unreadable folder'); return out; }
  for (const name of entries) {
    if (name === 'node_modules' || name.startsWith('.git')) continue;
    const path = join(dir, name);
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink()) out.skipped.add('links');
      else if (st.isDirectory()) depth < 3 ? files(path, depth + 1, out) : out.skipped.add('folders too deep');
      else if (!st.isFile() || !TEXT.has(extname(name).toLowerCase())) continue; // images, archives : l'IA ne les suit pas comme des consignes
      else if (st.size > MAX_FILE) out.skipped.add('files too large');
      else if (out.paths.length >= MAX_FILES) out.skipped.add('too many files');
      else out.paths.push(path);
    } catch { out.skipped.add('unreadable files'); }
  }
  return out;
}

/** Empreinte de tout le dossier (chemins, tailles, dates) : un script changé à côté de SKILL.md fait relancer le contrôle. */
export function fingerprint(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string, depth: number) => {
    let entries: string[];
    try { entries = readdirSync(d).sort(); } catch { return; }
    for (const name of entries) {
      if (name === 'node_modules' || name.startsWith('.git')) continue;
      const path = join(d, name);
      try {
        const st = lstatSync(path);
        h.update(`${relative(dir, path)}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}\n`);
        if (st.isDirectory() && depth < 4) walk(path, depth + 1);
      } catch { /* disparu */ }
    }
  };
  walk(dir, 0);
  return h.digest('hex').slice(0, 32);
}

export function inspect(text: string): Risk {
  const block = new Set<string>(), warn = new Set<string>();
  if (HIDDEN.test(text)) block.add('hidden characters');
  if (INVISIBLE.test(text)) warn.add('invisible characters');
  // Ce que l'IA lit comme une seule phrase : lignes d'un même paragraphe recollées, suites « \ » jointes, espaces réduits.
  // Sinon, couper « ignore all / previous instructions » en deux lignes suffirait à passer.
  const lines = text.replace(/\\\r?\n/g, ' ').replace(/([^\n])\r?\n(?=[^\n])/g, '$1 ').replace(/[ \t]+/g, ' ').split('\n');
  for (const line of lines) for (const [why, re, phrase] of BLOCK) {
    const m = re.exec(line);
    if (!m) continue;
    // Citée en exemple : signalée seulement. Le skill reste utilisable, la ligne est visible dans /skills.
    if (phrase && enclosed(line, m.index, m.index + m[0].length)) warn.add(`${why} (quoted)`); else block.add(why);
  }
  for (const [why, re] of WARN) if (lines.some(l => re.test(l))) warn.add(why);
  // Envoi de vos fichiers secrets : un envoi et un fichier sensible de la machine sur la même ligne.
  if (lines.some(line => UPLOAD.test(line) && SENSITIVE.test(line))) block.add('sends private files over the network');
  return { block: [...block], warn: [...warn] };
}

/** Contrôle tout le dossier du skill. SKILL.md doit être lu en entier, sinon le skill est bloqué ;
 *  pour les autres fichiers, ce qui n'a pas pu être lu est signalé (visible dans orch doctor). */
export function inspectSkill(dir: string): Risk {
  const all: Risk = { block: [], warn: [] };
  const main = join(dir, 'SKILL.md');
  try {
    const st = lstatSync(main);
    if (st.size > MAX_FILE * 3) all.block.push('SKILL.md too large to check');
    else { const r = inspect(readFileSync(main, 'utf8')); all.block.push(...r.block); all.warn.push(...r.warn); }
  } catch { all.block.push('SKILL.md could not be checked'); }
  const { paths, skipped } = files(dir);
  for (const file of paths) {
    if (file === main) continue;
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { skipped.add('unreadable files'); continue; }
    const r = inspect(text);
    all.block.push(...r.block); all.warn.push(...r.warn);
  }
  if (skipped.size) all.warn.push(`not checked: ${[...skipped].join(', ')}`);
  return { block: [...new Set(all.block)], warn: [...new Set(all.warn)] };
}
