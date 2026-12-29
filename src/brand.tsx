/** Identité Zigfreak : couleurs d'orch et logo du démarrage. Une seule source pour toutes les couleurs d'accent. */
import { Box, Text, useStdout } from 'ink';

/** Une seule couleur d'accent, atténuée (comme le sable de Claude Code) ; le reste en gris ou en couleur normale.
 *  Rouge, vert et jaune restent réservés aux états : erreur, succès, attention. */
export const THEME = { accent: '#D7875F', warm: '#D7875F', glow: '#D7AF87', muted: 'gray' } as const;

/** Lettres sur 3 lignes, en demi-blocs : lisibles et peu hautes. */
const FONT: Record<string, [string, string, string]> = {
  Z: ['▀▀█', '▄▀ ', '█▄▄'], I: ['█', '█', '█'], G: ['█▀▀▀', '█ ▀█', '▀▀▀▀'], F: ['█▀▀', '█▀ ', '▀  '],
  R: ['█▀▄', '█▀▄', '▀ ▀'], E: ['█▀▀', '█▀▀', '▀▀▀'], A: ['▄▀▄', '█▀█', '▀ ▀'], K: ['█ ▄', '█▀▄', '▀ ▀'],
};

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

/** Le tigre en orange atténué ; les yeux et les crocs en clair pour ressortir sans autre couleur. */
function Tiger() {
  const light = /[◢◣▼▐▌▀]/;
  return <Box flexDirection="column">{TIGER.map((row, r) =>
    <Text key={r}>{[...row].map((c, i) => <Text key={i} color={r >= 3 && light.test(c) ? THEME.glow : THEME.accent}>{c}</Text>)}</Text>)}</Box>;
}

/** En-tête du démarrage : le tigre et le grand logo si la place le permet, sinon une ligne. */
export function Banner({ tagline, details }: { tagline: string; details: string }) {
  const width = (useStdout().stdout as NodeJS.WriteStream).columns || 80, rows = logo('ZIGFREAK');
  const big = width >= 17 + 3 + rows[0]!.length + 6;
  const words = <>
    <Text><Text bold>orch</Text><Text> — {tagline}</Text></Text>
    <Text dimColor>{details}</Text>
  </>;
  return (
    <Box borderStyle="round" borderColor={THEME.muted} paddingX={1} flexDirection={big ? 'row' : 'column'}>
      {big ? <>
        <Tiger />
        <Box flexDirection="column" marginLeft={3} marginTop={2}>{rows.map((r, i) => <Text key={i} color={THEME.accent}>{r}</Text>)}<Box marginTop={1} flexDirection="column">{words}</Box></Box>
      </> : <><Text bold color={THEME.accent}>ZIGFREAK</Text>{words}</>}
    </Box>
  );
}
