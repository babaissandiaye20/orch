import './setup.js';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { ADAPTERS } from '../src/adapters.js';
import { cited, pdfReader, readDocuments } from '../src/documents.js';
import { addServer, BROWSER, browserServer, mcpPath, ownServers } from '../src/mcp.js';
import { sync as which } from '../src/which.js';

/** PDF d'une page, avec ou sans texte. */
function pdf(path: string, words: string): string {
  const text = words ? `BT /F1 24 Tf 72 700 Td (${words}) Tj ET` : '0 0 10 10 re f';
  const parts = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
    `<</Length ${text.length}>>stream\n${text}\nendstream`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  let out = '%PDF-1.4\n';
  const at = parts.map((p, i) => { const o = out.length; out += `${i + 1} 0 obj\n${p}\nendobj\n`; return o; });
  const x = out.length;
  writeFileSync(path, `${out}xref\n0 6\n0000000000 65535 f \n${at.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${x}\n%%EOF`);
  return path;
}
const place = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'orch-pdf-')));

test('documents cités : seulement des fichiers réels, avec espaces et guillemets, jamais un .env', () => {
  const d = place(), a = pdf(join(d, 'cahier des charges.pdf'), 'x'), b = pdf(join(d, 'b.pdf'), 'x');
  writeFileSync(join(d, '.env'), 'KEY=1'); mkdirSync(join(d, 'dossier.pdf'));
  assert.deepEqual(cited(`suis "${a}" et b.pdf, puis ${join(d, '.env')} absent.pdf dossier.pdf`, d), [a, b]);
  if (process.platform !== 'win32') assert.deepEqual(cited(`lis ${a.replaceAll(' ', '\\ ')}.`, d), [a]);
  assert.deepEqual(cited('corrige le menu', d), []);
});

test('un PDF cité devient du texte lisible par toutes les IA, effacé ensuite', async t => {
  if (!pdfReader()) { assert.ok(process.platform !== 'win32' || !process.env.CI, 'pdftotext de Git introuvable'); return t.skip('pdftotext absent'); }
  const d = place(), a = pdf(join(d, 'a.pdf'), 'BAOBAB'), vide = pdf(join(d, 'scan.pdf'), '');
  const docs = await readDocuments('lis a.pdf et scan.pdf', d);
  const text = /extracted: (.+)/.exec(docs.prompt)![1]!;
  assert.match(readFileSync(text, 'utf8'), /BAOBAB/);
  assert.deepEqual(docs.files, [a, vide]);
  assert.deepEqual(docs.unread, [vide]);
  docs.close();
  assert.equal(existsSync(docs.dir!), false);
});

test('sans pdftotext : le PDF est signalé, pas oublié', async () => {
  const d = place(), a = pdf(join(d, 'a.pdf'), 'BAOBAB'), docs = await readDocuments('a.pdf', d, '');
  assert.deepEqual([docs.unread, docs.dir], [[a], undefined]);
  assert.match(docs.prompt, /could not be extracted/);
});

test('Claude lit le document nommé, et rien de plus', () => {
  const rules = (documents: string[]) => ADAPTERS.claude.args('haiku', { readonly: false, auto: false, documents }, '').join(' ');
  assert.match(rules(['/home/x/a.pdf']), /Read\(\/\/home\/x\/a\.pdf\)/);
  assert.match(rules(['C:\\Users\\x\\a.pdf']), /Read\(\/\/C\/Users\/x\/a\.pdf\)/);
  assert.doesNotMatch(rules(['/home/x/*.pdf']), /\*\.pdf/);
});

test('navigateur : ajouté à mcp.json sans toucher aux autres serveurs, lancé par un chemin complet', () => {
  addServer('autre', { command: 'x' });
  addServer(BROWSER, browserServer());
  assert.deepEqual(Object.keys(ownServers()).sort(), ['autre', BROWSER]);
  assert.ok(existsSync(mcpPath()));
  assert.ok(isAbsolute(browserServer().command!) && isAbsolute(browserServer().args![0]!));
});

test('un lien « a.pdf » vers un fichier secret ou hors du projet n’ouvre rien', { skip: process.platform === 'win32' }, () => {
  const d = place(), dehors = place(), vrai = pdf(join(dehors, 'prive.pdf'), 'x');
  writeFileSync(join(dehors, 'id_rsa'), 'clé');
  symlinkSync(join(dehors, 'id_rsa'), join(d, 'cle.pdf')); symlinkSync(vrai, join(d, 'lien.pdf'));
  assert.deepEqual(cited('cle.pdf lien.pdf', d), []);
  assert.deepEqual(cited(vrai, d), [vrai]);
});

test('un programme posé dans le projet n’est jamais pris à la place du vrai', () => {
  const projet = place(), vrai = place(), name = process.platform === 'win32' ? 'outil.cmd' : 'outil';
  for (const d of [projet, vrai]) { writeFileSync(join(d, name), ''); chmodSync(join(d, name), 0o755); }
  assert.equal(which('outil', { path: ['', '.', vrai].join(delimiter), cwd: projet })?.toLowerCase(), join(vrai, name).toLowerCase());
  assert.equal(which('outil', { path: ['', '.'].join(delimiter), cwd: projet }), undefined);
});
