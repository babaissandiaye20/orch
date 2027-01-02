/** Écrans plein format : ce que fait chaque agent, et l'approbation des changements. */
import { THEME } from './brand.js';
import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import { t } from './i18n.js';
import { Prompt } from './input.js';
import type { Permission, Reply } from './live.js';
import type { AgentView, Answer, Change } from './session.js';

interface Line { text: string; color?: string; dim?: boolean; bold?: boolean }

/** Découpe à la largeur de l'écran, pour que le défilement compte de vraies lignes. */
export function wrap(lines: Line[], width: number): Line[] {
  return lines.flatMap(line => {
    // Un fichier peut contenir des séquences qui piloteraient le terminal : elles ne sont jamais affichées.
    const text = line.text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\t/g, '  ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
    if (text.length <= width) return [{ ...line, text }];
    return Array.from({ length: Math.ceil(text.length / width) }, (_, i) => ({ ...line, text: text.slice(i * width, (i + 1) * width) }));
  });
}

export interface FileDiff { file: string; lines: Line[]; added: number; removed: number }
/** Diff git → un bloc par fichier, sans les en-têtes techniques. */
export function parseDiff(diff: string): FileDiff[] {
  return diff.split(/^(?=diff --git )/m).filter(b => b.startsWith('diff --git ')).map(block => {
    const all = block.replace(/\n$/, '').split('\n'), start = all.findIndex(l => l.startsWith('@@'));
    const head = start < 0 ? all : all.slice(0, start), body = start < 0 ? [] : all.slice(start);
    const name = (prefix: string) => head.find(l => l.startsWith(prefix))?.slice(prefix.length).replace(/^"?[ab]\//, '').replace(/"?\t?$/, '');
    const to = name('+++ '), from = name('--- ');
    const file = (to && to !== '/dev/null' ? to : from && from !== '/dev/null' ? from : / "?b\/(.*?)"?$/.exec(all[0]!)?.[1]) ?? '?';
    const lines = body.map((l): Line => l.startsWith('@@') ? { text: l, color: THEME.accent, dim: true } : l.startsWith('+') ? { text: l, color: 'green' } : l.startsWith('-') ? { text: l, color: 'red' } : { text: l });
    // Droits, renommage, binaire : aucune ligne de contenu, mais il faut quand même le voir avant d'approuver.
    const facts = head.slice(1).filter(l => /^(new file|deleted file|old mode|new mode|rename|Binary)/.test(l)).map((l): Line => ({ text: l, dim: true }));
    return { file, lines: [...facts, ...lines], added: body.filter(l => l.startsWith('+')).length, removed: body.filter(l => l.startsWith('-')).length };
  });
}

/** Texte défilant avec des onglets en haut. `follow` : reste en bas tant qu'on n'a pas remonté. */
function Pane({ tabs, at, lines, help, follow, onTab, onBack, onKey }: { tabs: { label: string; color?: string }[]; at: number; lines: Line[]; help: string; follow?: boolean; onTab(i: number): void; onBack(): void; onKey?(input: string): void }) {
  const stdout = useStdout().stdout as NodeJS.WriteStream;
  const width = Math.max(20, (stdout.columns || 80) - 4), height = Math.max(5, (stdout.rows || 24) - 9);
  const shown = wrap(lines, width), end = Math.max(0, shown.length - height);
  const [top, setTop] = useState<number | null>(follow ? null : 0); // null = suivre la fin
  const from = Math.min(top ?? end, end);
  const move = (by: number) => { const next = Math.max(0, Math.min(end, from + by)); setTop(follow && next === end ? null : next); };
  const tab = (by: number) => { if (tabs.length > 1) { onTab((at + by + tabs.length) % tabs.length); setTop(follow ? null : 0); } };
  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === 'c')) onBack();
    else if (key.leftArrow || (key.tab && key.shift)) tab(-1);
    else if (key.rightArrow || key.tab) tab(1);
    else if (key.upArrow) move(-1);
    else if (key.downArrow) move(1);
    else if (key.pageUp) move(-height);
    else if (key.pageDown || input === ' ') move(height);
    else if (key.home) move(-shown.length);
    else if (key.end) move(shown.length);
    else if (input) onKey?.(input);
  });
  // Les onglets voisins restent visibles même s'il y a des dizaines de fichiers.
  const near = Math.max(0, Math.min(at - 1, tabs.length - 4));
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={1}>
      <Text wrap="truncate">{near > 0 ? '… ' : ''}{tabs.slice(near, near + 4).map((x, i) => <Text key={near + i} inverse={near + i === at} {...(x.color && { color: x.color })}> {x.label} </Text>)}{near + 4 < tabs.length ? ' …' : ''}<Text dimColor>  {at + 1}/{tabs.length}</Text></Text>
      <Box flexDirection="column" height={Math.min(height, Math.max(1, shown.length))}>
        {shown.slice(from, from + height).map((l, i) => <Text key={from + i} wrap="truncate" dimColor={l.dim ?? false} bold={l.bold ?? false} {...(l.color && { color: l.color })}>{l.text || ' '}</Text>)}
      </Box>
      <Text dimColor wrap="truncate">{shown.length > height ? `${Math.round((from + height) / shown.length * 100)}% · ` : ''}{help}</Text>
    </Box>
  );
}

const COLOR = { waiting: 'gray', working: THEME.warm, done: 'green', failed: 'red' } as const;

/** Passer d'un agent à l'autre, pendant et après le travail. */
export function AgentsView({ agents, onBack }: { agents: AgentView[]; onBack(): void }) {
  const [id, setId] = useState(() => (agents.find(a => a.status === 'working') ?? agents.at(-1))!.id);
  const [changes, setChanges] = useState(false);
  const [diff, setDiff] = useState('');
  const at = Math.max(0, agents.findIndex(a => a.id === id)), agent = agents[at]!;
  const read = agent.diff;
  useEffect(() => {
    if (!changes || !read) return;
    let closed = false, timer: NodeJS.Timeout | undefined;
    const refresh = async () => {
      const text = await read().catch(() => '');
      if (closed) return;
      setDiff(text);
      if (agent.status === 'working') timer = setTimeout(refresh, 2000);
    };
    void refresh();
    return () => { closed = true; clearTimeout(timer); };
  }, [changes, id, agent.status, read]);
  const log = agent.log.flatMap((e): Line[] => e.kind === 'tool' ? [{ text: `● ${e.text}`, color: THEME.accent }] : e.text.trim().split('\n').map(text => ({ text })));
  if (agent.status === 'failed') log.push({ text: `✗ ${agent.activity}`, color: 'red' });
  const files = changes ? parseDiff(diff) : [];
  const lines: Line[] = changes
    ? files.length ? files.flatMap(f => [{ text: `${f.file}  +${f.added} −${f.removed}`, bold: true }, ...f.lines]) : [{ text: t().noChange, dim: true }]
    : log.length ? log : [{ text: agent.activity || t().noActivity, dim: true }];
  return <Pane key={`${id} ${changes}`} follow={!changes} at={at} lines={lines} help={`${agent.route ? `${agent.route.cli} · ${agent.route.model} · ` : ''}${t().agentKeys}`}
    tabs={agents.map(a => ({ label: `${a.id} ${a.title.replace(/\s+/g, ' ').slice(0, 24)}`, color: COLOR[a.status] }))}
    onTab={i => { setDiff(''); setId(agents[i]!.id); }} onBack={onBack} onKey={k => { if (k === 'd') { setDiff(''); setChanges(c => !c); } }} />;
}

/** Rien n'est écrit dans le projet avant la réponse. Seules les flèches et Entrée agissent : une phrase en cours de frappe n'approuve rien. */
export function Review({ change, onAnswer, onAcceptAll }: { change: Change; onAnswer(a: Answer): void; onAcceptAll(): void }) {
  const [screen, setScreen] = useState<'menu' | 'diff' | 'fix' | 'tests'>('menu');
  const [index, setIndex] = useState(0);
  const [file, setFile] = useState(0);
  const [tests, setTests] = useState<{ title: string; output: string; color: string } | null>(null);
  const files = parseDiff(change.diff);
  const run = async () => {
    setTests({ title: t().testing1, output: '', color: THEME.accent });
    setScreen('tests');
    const r = await change.test!.run();
    setTests({ title: r.ok === null ? t().testsNone : r.ok ? t().testsOk : t().testsBad, output: r.output, color: r.ok ? 'green' : r.ok === null ? 'yellow' : 'red' });
  };
  const items: { label: string; hint?: string; run(): void }[] = [
    { label: t().seeChanges, run: () => setScreen('diff') },
    ...(change.test ? [{ label: t().runTests(change.test.command), hint: tests && tests.title !== t().testing1 ? tests.title : t().testsHint, run: () => tests?.title === t().testing1 ? setScreen('tests') : void run() }] : []),
    { label: t().accept, hint: t().acceptHint, run: () => onAnswer('accept') },
    { label: t().acceptAll, run: onAcceptAll },
    { label: t().askFix, run: () => setScreen('fix') },
    { label: t().refuse, hint: t().refuseHint, run: () => onAnswer('refuse') },
  ];
  useInput((_input, key) => {
    if (key.upArrow) setIndex(i => (i - 1 + items.length) % items.length);
    else if (key.downArrow) setIndex(i => (i + 1) % items.length);
    else if (key.return) items[index]!.run();
  }, { isActive: screen === 'menu' });
  useInput((_input, key) => { if (key.escape) setScreen('menu'); }, { isActive: screen === 'fix' });

  if (screen === 'diff' && files.length) return <Pane at={file} lines={files[file]!.lines} help={t().viewKeys} onTab={setFile} onBack={() => setScreen('menu')}
    tabs={files.map(f => ({ label: `${f.file.split('/').at(-1)} +${f.added} −${f.removed}` }))} />;
  if (screen === 'tests' && tests) return <Pane key={tests.title} follow at={0} tabs={[{ label: tests.title, color: tests.color }]} lines={(tests.output || ' ').split('\n').map(text => ({ text }))}
    help={t().viewKeys} onTab={() => {}} onBack={() => setScreen('menu')} />;
  if (screen === 'fix') return <Box flexDirection="column"><Text bold color="yellow">{t().whatFix}</Text><Prompt active history={[]} onSubmit={fix => onAnswer({ fix })} /></Box>;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold color="yellow">{t().review(change.files.length)}</Text>
      {files.slice(0, 10).map(f => <Text key={f.file} wrap="truncate">  {f.file} <Text color="green">+{f.added}</Text> <Text color="red">−{f.removed}</Text></Text>)}
      {files.length > 10 && <Text dimColor>  … {files.length - 10}</Text>}
      <Text> </Text>
      {items.map((item, i) => <Text key={i} wrap="truncate" {...(i === index && { color: THEME.accent })}>{i === index ? '❯ ' : '  '}{i + 1}. {item.label}{item.hint ? <Text dimColor>  {item.hint}</Text> : null}</Text>)}
      <Text dimColor>{t().reviewKeys}</Text>
    </Box>
  );
}

export interface Question extends Permission { by: string; title: string }
/** Un agent attend. Une phrase en cours de frappe, terminée par Entrée, ne doit jamais valoir accord. */
export function Permit({ question, more, active, onReply, onAuto }: { question: Question; more: number; active: boolean; onReply(r: Reply): void; /** Passer en mode auto : cette question et les suivantes sont acceptées. */ onAuto?(): void }) {
  const stdout = useStdout().stdout as NodeJS.WriteStream;
  const [index, setIndex] = useState(0);
  const [telling, setTelling] = useState(false);
  const quiet = useRef(Date.now() + 600); // pas de réponse avant : l'écran vient d'apparaître
  const lines = wrap(question.detail.split('\n').map(text => ({ text })), Math.max(20, (stdout.columns || 80) - 8)), max = Math.max(5, (stdout.rows || 24) - 14);
  const items: { label: string; run(): void }[] = [
    { label: t().yes, run: () => onReply({ allow: true }) },
    ...(question.rules.length ? [{ label: t().yesAlways(question.rules.map(r => wrap([{ text: r }], 200)[0]!.text).join(', ')), run: () => onReply({ allow: true, remember: true }) }] : []),
    { label: t().no, run: () => onReply({ allow: false }) },
    { label: t().noTell, run: () => setTelling(true) },
    ...(onAuto ? [{ label: t().yesAuto, run: onAuto }] : []),
  ];
  useInput((input, key) => {
    if (key.upArrow) setIndex(i => (i - 1 + items.length) % items.length);
    else if (key.downArrow) setIndex(i => (i + 1) % items.length);
    else if (key.return) { if (Date.now() > quiet.current) items[index]!.run(); }
    else if (key.escape) onReply({ allow: false });
    else if (input) quiet.current = Date.now() + 1000;
  }, { isActive: active && !telling });
  useInput((_input, key) => { if (key.escape) setTelling(false); }, { isActive: active && telling });
  if (telling) return <Box flexDirection="column"><Text bold color="yellow">{t().tellAgent}</Text><Prompt active={active} history={[]} onSubmit={message => onReply({ allow: false, message })} /></Box>;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold color="yellow">{t().permitTitle(question.by)} {question.tool}</Text>
      <Text dimColor wrap="truncate">{question.title}</Text>
      <Box flexDirection="column" paddingX={2} marginY={1}>
        {lines.slice(0, max).map((l, i) => <Text key={i}>{l.text || ' '}</Text>)}
        {lines.length > max && <Text color="red">{t().moreLines(lines.length - max)}</Text>}
      </Box>
      {items.map((item, i) => <Text key={i} {...(i === index && { color: THEME.accent })}>{i === index ? '❯ ' : '  '}{i + 1}. {item.label}</Text>)}
      <Text dimColor>{t().permitHint}</Text>
      <Text dimColor>{more ? `${t().morePermits(more)} · ` : ''}{t().reviewKeys}</Text>
    </Box>
  );
}
