/** A files-only home draft becomes a first message the engine accepts; drafts with text are unchanged. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';

const extracted = spawnSync('python3', ['-I', '-c', `
import ast, json, sys
from pathlib import Path
tree = ast.parse(Path(sys.argv[1]).read_text())
patches = next(ast.literal_eval(n.value) for n in tree.body if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == 'UI_PATCHES' for t in n.targets))
print(json.dumps([[a, b] for a, b in patches if 'b.input' in a or 'handleSend:ee' in a]))
`, new URL('../image/rebrand/rebrand.py', import.meta.url).pathname], { encoding: 'utf8' });
assert.equal(extracted.status, 0, extracted.stderr);
const patches = JSON.parse(extracted.stdout);

// The real overlay helper, sliced from its one-line definition.
const overlay = fs.readFileSync(new URL('../image/rebrand/overlay/wp-overlay.js', import.meta.url), 'utf8');
const helperStart = overlay.indexOf('function attachmentOnlyInput(');
assert.ok(helperStart > 0);
const helper = overlay.slice(helperStart, overlay.indexOf('\n', helperStart));

// Reduced shape of the upstream first-message hook and home send gate; the anchors are kept byte for byte.
const upstream = 'async function initial(I,send,title){const s=null;'
  + 'const b=JSON.parse(I),A=typeof b.input=="string"?b.input:"",c=Array.isArray(b.files)?b.files.map(M=>typeof M=="string"?Xt(M):M).filter(Jt):[];s?.()'
  + ';title(A);await send({input:A,files:c})}'
  + 'function gate(g,c,l,_){const he=g||!c.trim()||!_;return{handleSend:ee,isButtonDisabled:he}}';

function load(label) {
  assert.equal(patches.length, 2);
  let source = upstream;
  for (const [before, after] of patches) {
    assert.equal(source.split(before).length, 2, before);
    source = source.replace(before, () => after);
  }
  const context = vm.createContext({ Xt: path => path, Jt: Boolean, ee: null });
  vm.runInContext(helper + ';var t=()=>' + JSON.stringify(label) + ';window={wpUI:{attachmentOnlyInput}};' + source, context);
  return context;
}

async function firstMessage(draft, label = '[Attachment]') {
  const sent = [], titles = [];
  await load(label).initial(JSON.stringify(draft), async message => { sent.push(message); }, name => titles.push(name));
  assert.equal(sent.length, 1);
  // Copy arrays out of the VM realm so deepStrictEqual compares values, not prototypes.
  return { ...sent[0], files: [...sent[0].files], title: titles[0] };
}

test('an attachment-only draft sends the attachment label with its files', async () => {
  const message = await firstMessage({ input: '', files: ['/work/uploads/report.pdf'] }, '[附件]');
  assert.equal(message.input, '[附件]');
  assert.ok(message.input.trim().length > 0);
  assert.deepEqual(message.files, ['/work/uploads/report.pdf']);
  assert.equal(message.title, '[附件]');
});

test('whitespace-only text with files is treated as attachment-only', async () => {
  const message = await firstMessage({ input: '  \n', files: ['/work/uploads/a.png'] });
  assert.equal(message.input, '[Attachment]');
});

test('a draft with text keeps its text exactly, with or without files', async () => {
  assert.equal((await firstMessage({ input: ' summarize this ', files: ['/work/uploads/a.pdf'] })).input, ' summarize this ');
  assert.equal((await firstMessage({ input: 'hello' })).input, 'hello');
});

test('a draft with neither text nor files is passed through unchanged', async () => {
  const message = await firstMessage({ input: '' });
  assert.equal(message.input, '');
  assert.deepEqual(message.files, []);
});

test('the home send button accepts files without text and still needs text or files', () => {
  const { gate } = load('[Attachment]');
  assert.equal(gate(false, '', ['/f'], 'claude').isButtonDisabled, false);
  assert.equal(gate(false, '', [], 'claude').isButtonDisabled, true);
  assert.equal(gate(false, 'hi', [], 'claude').isButtonDisabled, false);
  assert.equal(gate(true, '', ['/f'], 'claude').isButtonDisabled, true);
});
