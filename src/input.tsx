import { useState } from 'react';
import { THEME } from './brand.js';
import { Box, Text, useInput, usePaste } from 'ink';
import { matching } from './commands.js';
import { t } from './i18n.js';

/** Zone de saisie : curseur, historique, collage, plusieurs lignes (Ctrl-J), complétion des commandes. */
export function Prompt({ active, history, onSubmit, onTab }: { active: boolean; history: string[]; onSubmit(text: string): void; onTab?(): void }) {
  const [{ text, at }, set] = useState({ text: '', at: 0 });
  const [back, setBack] = useState(0); // 0 = saisie en cours, 1 = dernière demande…
  const [pick, setPick] = useState(0);
  const options = matching(text);
  const selected = options[Math.min(pick, options.length - 1)];
  const put = (value: string, cursor = value.length) => { set({ text: value, at: cursor }); setPick(0); };
  const insert = (s: string) => set(p => ({ text: p.text.slice(0, p.at) + s + p.text.slice(p.at), at: p.at + s.length }));

  usePaste(s => insert(s.replace(/\r\n?/g, '\n')), { isActive: active });
  useInput((input, key) => {
    if (input.length > 1 && input.endsWith('\r')) { // texte et Entrée reçus d'un bloc
      const value = (text.slice(0, at) + input.slice(0, -1) + text.slice(at)).replace(/\r\n?/g, '\n').trim();
      if (value) { onSubmit(value); put(''); setBack(0); }
    } else if (key.return) {
      const value = selected ? `/${selected[0]}` : text.trim();
      if (value) { onSubmit(value); put(''); setBack(0); }
    } else if (key.tab) { if (key.shift) return; if (selected) put(`/${selected[0]} `); else if (!text) onTab?.(); }
    else if (key.upArrow || key.downArrow) {
      const step = key.upArrow ? 1 : -1;
      if (options.length) return setPick((pick - step + options.length) % options.length);
      const next = Math.max(0, Math.min(history.length, back + step));
      if (next !== back) { setBack(next); put(next ? history[history.length - next]! : ''); }
    } else if (key.leftArrow) set(p => ({ ...p, at: Math.max(0, p.at - 1) }));
    else if (key.rightArrow) set(p => ({ ...p, at: Math.min(p.text.length, p.at + 1) }));
    else if (key.home || (key.ctrl && input === 'a')) set(p => ({ ...p, at: 0 }));
    else if (key.end || (key.ctrl && input === 'e')) set(p => ({ ...p, at: p.text.length }));
    else if (key.ctrl && input === 'u') put('');
    else if (key.ctrl && input === 'w') set(p => { const head = p.text.slice(0, p.at).replace(/\S+\s*$/, ''); return { text: head + p.text.slice(p.at), at: head.length }; });
    else if ((key.ctrl && input === 'j') || input === '\n') insert('\n');
    else if (key.backspace) { set(p => p.at ? { text: p.text.slice(0, p.at - 1) + p.text.slice(p.at), at: p.at - 1 } : p); setPick(0); }
    else if (key.delete) set(p => ({ ...p, text: p.text.slice(0, p.at) + p.text.slice(p.at + 1) }));
    else if (input && !key.ctrl && !key.meta && !key.escape) { insert(input); setPick(0); }
  }, { isActive: active });

  const under = text[at];
  return (
    <Box flexDirection="column">
      <Box borderStyle="round" borderColor={active ? THEME.accent : 'gray'} paddingX={1}>
        <Text color={THEME.accent}>› </Text>
        {text ? <Text>{text.slice(0, at)}<Text inverse>{under && under !== '\n' ? under : ' '}</Text>{under === '\n' ? '\n' : ''}{text.slice(at + 1)}</Text>
          : <Text dimColor><Text inverse> </Text>{t().placeholder}</Text>}
      </Box>
      {options.map(([name, help]) => (
        <Text key={name} {...(name === selected?.[0] ? { color: THEME.accent } : { dimColor: true })}>  /{name.padEnd(12)}{help}</Text>
      ))}
    </Box>
  );
}

export interface MenuItem<T> { label: string; hint?: string; value: T }

/** Cases à cocher : Espace coche ou décoche, Entrée valide la liste (indices dans `items`). */
export interface Checks { checked: boolean[]; onDone(chosen: number[]): void; /** Échap : sinon on ferme sans rien changer. */ onCancel?(): void }

/** Liste à choisir : flèches, Entrée, Échap ; taper du texte filtre. Avec `checks`, Espace coche. */
export function Menu<T>({ title, items, loading, checks, onSelect, onCancel }: { title: string; items: MenuItem<T>[]; loading?: string; checks?: Checks; onSelect(value: T): void; onCancel(): void }) {
  const [filter, setFilter] = useState('');
  const [index, setIndex] = useState(0);
  const [ticked, setTicked] = useState<boolean[]>(() => items.map((_, i) => checks?.checked[i] ?? false));
  const all = items.map((item, i) => ({ ...item, i }));
  const shown = all.filter(i => `${i.label} ${i.hint ?? ''}`.toLowerCase().includes(filter.toLowerCase()));
  const at = Math.min(index, Math.max(0, shown.length - 1)), size = 12;
  const from = Math.max(0, Math.min(at - 5, shown.length - size));
  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === 'c')) { checks?.onCancel?.(); onCancel(); }
    else if (checks && key.return) checks.onDone(ticked.flatMap((on, i) => on ? [i] : []));
    else if (checks && input === ' ') { const item = shown[at]; if (item) setTicked(t => t.map((on, i) => i === item.i ? !on : on)); }
    else if (key.return) { const item = shown[at]; if (item) onSelect(item.value); }
    else if (key.upArrow) setIndex(Math.max(0, at - 1));
    else if (key.downArrow) setIndex(Math.min(shown.length - 1, at + 1));
    else if (key.backspace) { setFilter(filter.slice(0, -1)); setIndex(0); }
    else if (input && !key.ctrl && !key.meta) { setFilter(filter + input); setIndex(0); }
  });
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={THEME.accent} paddingX={1}>
      <Text bold>{title}{filter ? <Text color="yellow">  “{filter}”</Text> : null}</Text>
      {shown.slice(from, from + size).map((item, i) => (
        <Text key={from + i} wrap="truncate" {...(from + i === at && { color: THEME.accent })}>{from + i === at ? '❯ ' : '  '}{checks ? (ticked[item.i] ? '◉ ' : '○ ') : ''}{item.label}{item.hint ? <Text dimColor>  {item.hint}</Text> : null}</Text>
      ))}
      {!shown.length && !loading && <Text dimColor>{t().nothing}</Text>}
      <Text dimColor>{loading ? `${loading} ` : ''}{shown.length > size ? `${at + 1}/${shown.length} · ` : ''}{checks ? t().checkHelp : t().menuHelp}</Text>
    </Box>
  );
}

/** Saisie d'une clé : seuls le nombre de caractères et les 4 derniers sont montrés. */
export function Secret({ title, onSubmit, onCancel }: { title: string; onSubmit(value: string): void; onCancel(): void }) {
  const [value, setValue] = useState('');
  const add = (s: string) => setValue(v => v + s.replace(/\s/g, ''));
  usePaste(add);
  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === 'c')) onCancel();
    else if (key.return) { if (value) onSubmit(value); }
    else if (input.length > 1 && input.endsWith('\r')) onSubmit((value + input).replace(/\s/g, ''));
    else if (key.backspace) setValue(v => v.slice(0, -1));
    else if (key.ctrl && input === 'u') setValue('');
    else if (input && !key.ctrl && !key.meta) add(input);
  });
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text bold>{title}</Text>
      <Text><Text color="yellow">› </Text>{'•'.repeat(Math.min(40, Math.max(0, value.length - 4)))}{value.length > 12 ? value.slice(-4) : '•'.repeat(Math.min(4, value.length))}<Text inverse> </Text></Text>
      <Text dimColor>{t().keyHelp}</Text>
    </Box>
  );
}
