/** Affiche le Markdown courant des réponses : titres, listes, gras, code. Le reste passe tel quel. */
import { Text } from 'ink';

function inline(line: string) {
  return line.split(/(\*\*[^*]+\*\*|`[^`]+`)/).map((part, i) =>
    /^\*\*[^*]+\*\*$/.test(part) ? <Text key={i} bold>{part.slice(2, -2)}</Text>
      : /^`[^`]+`$/.test(part) ? <Text key={i} color="cyan">{part.slice(1, -1)}</Text> : part);
}

export function Markdown({ text }: { text: string }) {
  let code = false;
  const lines = text.split('\n').flatMap((line, i) => {
    if (/^\s*```/.test(line)) { code = !code; return []; }
    if (code) return [<Text key={i} color="cyan">{`  ${line}`}</Text>];
    const title = /^#{1,6}\s+(.*)$/.exec(line);
    if (title) return [<Text key={i} bold color="cyan">{title[1]!.replace(/\*\*/g, '')}</Text>];
    return [<Text key={i}>{inline(line.replace(/^(\s*)[-*]\s+/, '$1• ')) }</Text>];
  });
  return <Text>{lines.flatMap((line, i) => i ? ['\n', line] : [line])}</Text>;
}
