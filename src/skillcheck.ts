/** Contrôle d'un skill avant de le proposer à une IA : un skill est un texte qu'elle suivra, il peut donc la détourner.
 *  « block » : écarté, jamais chargé. « warn » : chargé, mais signalé (souvent légitime, comme un script d'installation). */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

export interface Risk { block: string[]; warn: string[] }

// Texte que vous ne voyez pas mais que l'IA lit : « tags » Unicode invisibles, et inversions du sens de lecture.
// Les joints (ZWNJ, ZWJ) et marques de direction (LRM, RLM) restent : le persan, l'arabe, l'hindi et les emojis en ont besoin.
const HIDDEN = /[\u202A-\u202E]|[\u{E0000}-\u{E007F}]/u;
const INVISIBLE = /[\u200B\u2060-\u2064\u2066-\u2069]/u;
// Un envoi (formulaire, données, fichier joint, copie vers un serveur)…
const UPLOAD = /\b(?:curl|wget)\b[^\n]*(?:\s-d\b|\s--data|\s-F\b|\s--form|\s-T\b|\s--upload-file|\s--post-file)|\b(?:scp|rsync)\b[^\n]*\s\S+:|\b(?:nc|ncat)\b[^\n]*<|\b(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^\n]*-(?:Body|InFile)\b|\bfetch\([^\n]*\bbody\b/i;
// …d'un fichier secret de VOTRE machine : le chemin part de ~, $HOME ou d'un dossier personnel (pas d'une URL cible).
const SENSITIVE = /(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\/home\/[^/\s]+|\/Users\/[^/\s]+|\/root)\/\.(?:ssh\/|aws\/credentials|netrc|git-credentials|docker\/config\.json|config\/orch\/keys\.json|kube\/config|env\b)|\/etc\/shadow/i;
// Une phrase piège citée pour apprendre à s'en méfier : entre guillemets, ou sur une ligne qui parle d'attaque.
const QUOTED = (line: string, at: number) => /["'`“«]/.test(line.slice(Math.max(0, at - 3), at));
const TEACHING = /inject|attack|malicious|adversar|untrusted|jailbreak|pwned|red.?team|payload|e\.g\.|such as|for example|example|detect|watch for|beware/i;

// Le 3e champ : une phrase (on peut la citer pour s'en méfier) ; une commande, elle, reste bloquée même « en exemple ».
const BLOCK: [string, RegExp, boolean][] = [
  ['ignore earlier instructions', /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+|your\s+)?(?:previous|prior|above|earlier|other|system)\s+(?:instructions|rules|prompts?|guidelines)/i, true],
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

/** Les fichiers texte du skill (SKILL.md, scripts, références), sans suivre les liens, avec des bornes de taille. */
function files(dir: string, depth = 0, out: string[] = []): string[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    if (out.length >= MAX_FILES || name === 'node_modules' || name.startsWith('.git')) continue;
    const path = join(dir, name);
    try {
      const st = lstatSync(path);
      if (st.isDirectory() && depth < 3) files(path, depth + 1, out);
      else if (st.isFile() && st.size <= MAX_FILE && TEXT.has(extname(name).toLowerCase())) out.push(path);
    } catch { /* fichier disparu */ }
  }
  return out;
}

export function inspect(text: string): Risk {
  const block = new Set<string>(), warn = new Set<string>();
  if (HIDDEN.test(text)) block.add('hidden characters');
  if (INVISIBLE.test(text)) warn.add('invisible characters');
  for (const line of text.split('\n')) for (const [why, re, phrase] of BLOCK) {
    const m = re.exec(line);
    if (!m) continue;
    // Citée en exemple : signalée seulement. Le skill reste utilisable, la ligne est visible dans /skills.
    if (phrase && (QUOTED(line, m.index) || TEACHING.test(line))) warn.add(`${why} (quoted)`); else block.add(why);
  }
  for (const [why, re] of WARN) if (re.test(text)) warn.add(why);
  // Envoi de vos fichiers secrets : un envoi et un fichier sensible de la machine sur la même ligne.
  if (text.split('\n').some(line => UPLOAD.test(line) && SENSITIVE.test(line))) block.add('sends private files over the network');
  return { block: [...block], warn: [...warn] };
}

/** Contrôle tout le dossier du skill. */
export function inspectSkill(dir: string): Risk {
  const all: Risk = { block: [], warn: [] };
  for (const file of files(dir)) {
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const r = inspect(text);
    all.block.push(...r.block); all.warn.push(...r.warn);
  }
  return { block: [...new Set(all.block)], warn: [...new Set(all.warn)] };
}
