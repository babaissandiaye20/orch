/** Identité Zigfreak : couleurs d'orch et logo du démarrage. Une seule source pour toutes les couleurs d'accent. */
import { Box, Text, useStdout } from 'ink';

/** Dégradé « coucher de soleil » : or → orange → rose → violet. */
export const SUNSET = ['#FFB000', '#FF6B35', '#F72585', '#B5179E', '#7209B7'];
export const THEME = { accent: '#F72585', warm: '#FF8C42', glow: '#FFB000' } as const;

/** Lettres sur 3 lignes, en demi-blocs : lisibles et peu hautes. */
const FONT: Record<string, [string, string, string]> = {
  Z: ['▀▀█', '▄▀ ', '█▄▄'], I: ['█', '█', '█'], G: ['█▀▀▀', '█ ▀█', '▀▀▀▀'], F: ['█▀▀', '█▀ ', '▀  '],
  R: ['█▀▄', '█▀▄', '▀ ▀'], E: ['█▀▀', '█▀▀', '▀▀▀'], A: ['▄▀▄', '█▀█', '▀ ▀'], K: ['█ ▄', '█▀▄', '▀ ▀'],
};

const hex = (c: string) => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16));
/** Couleur du dégradé à la position p (0 à 1). */
export function shade(p: number, stops = SUNSET): string {
  const x = Math.min(0.9999, Math.max(0, p)) * (stops.length - 1), i = Math.floor(x), f = x - i;
  const [a, b] = [hex(stops[i]!), hex(stops[i + 1]!)];
  return `#${a.map((v, k) => Math.round(v + (b[k]! - v) * f).toString(16).padStart(2, '0')).join('')}`;
}

/** Un texte, chaque caractère teinté selon sa place dans le dégradé. */
export function Gradient({ text, bold }: { text: string; bold?: boolean }) {
  const chars = [...text], n = Math.max(1, chars.length - 1);
  return <Text bold={bold}>{chars.map((c, i) => <Text key={i} color={shade(i / n)}>{c}</Text>)}</Text>;
}

/** Les 3 lignes du logo pour un mot. */
export function logo(word: string): string[] {
  const letters = [...word.toUpperCase()].map(c => FONT[c] ?? [' ', ' ', ' ']);
  return [0, 1, 2].map(row => letters.map(l => l[row]).join(' '));
}

/** La mascotte : un tigre à dents de sabre. Symétrique sur 17 colonnes, rayures sur le front. */
export const TIGER = [
  '▄▀▄           ▄▀▄',
  '█ ▀▄▄▄▄▄▄▄▄▄▄▄▀ █',
  '█  ▀▄ ▄▄▄▄▄ ▄▀  █',
  '█  ◢█▌     ▐█◣  █',
  '█       ▼       █',
  ' ▀▄  ▐▌   ▐▌  ▄▀ ',
  '     ▐▌   ▐▌     ',
  '      ▀   ▀      ',
];

/** Le tigre en dégradé, de l'or du front au violet des crocs. */
function Tiger() {
  return <Box flexDirection="column">{TIGER.map((row, r) =>
    <Text key={r}>{[...row].map((c, i) => <Text key={i} color={shade(i / 17 * 0.5 + r / TIGER.length * 0.5)}>{c}</Text>)}</Text>)}</Box>;
}

/** En-tête du démarrage : le tigre et le grand logo si la place le permet, sinon une ligne. */
export function Banner({ tagline, details }: { tagline: string; details: string }) {
  const width = (useStdout().stdout as NodeJS.WriteStream).columns || 80, rows = logo('ZIGFREAK');
  const big = width >= 17 + 3 + rows[0]!.length + 6;
  const words = <>
    <Text><Text bold color={THEME.glow}>orch</Text><Text color="white"> — {tagline}</Text></Text>
    <Text dimColor>{details}</Text>
  </>;
  return (
    <Box borderStyle="round" borderColor={THEME.accent} paddingX={1} flexDirection={big ? 'row' : 'column'}>
      {big ? <>
        <Tiger />
        <Box flexDirection="column" marginLeft={3} marginTop={2}>{rows.map((r, i) => <Gradient key={i} text={r} />)}<Box marginTop={1} flexDirection="column">{words}</Box></Box>
      </> : <><Gradient bold text="ZIGFREAK" />{words}</>}
    </Box>
  );
}
