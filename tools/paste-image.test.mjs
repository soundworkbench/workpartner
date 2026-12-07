/** Pasted clipboard images: unique upload names across input remounts, and failures are surfaced. */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';

const extracted = spawnSync('python3', ['-I', '-c', `
import ast, json, sys
from pathlib import Path
tree = ast.parse(Path(sys.argv[1]).read_text())
patches = next(ast.literal_eval(n.value) for n in tree.body if isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id == 'UI_PATCHES' for t in n.targets))
print(json.dumps([[a, b] for a, b in patches if 'E.next()' in a or 'Unsupported image type:' in a]))
`, new URL('../image/rebrand/rebrand.py', import.meta.url).pathname], { encoding: 'utf8' });
assert.equal(extracted.status, 0, extracted.stderr);
const patches = JSON.parse(extracted.stdout);

// Reduced shape of the upstream paste loop: the anchors are kept byte for byte.
const upstream = 'async function paste(files,E,Q,o){const p=[];for(const r of files){const x=".png";'
  + 'if(r.type.startsWith("image/"))try{let _;if(r.name!=="image.png")_=r.name;'
  + 'else if(E)_=`image-${E.next()}${x}`;else _="pasted"+x;const k=await Q(_);k&&p.push(k)}'
  + 'catch(f){if(f instanceof Error&&f.message==="FILE_TOO_LARGE")throw f;console.error("failed:",f)}'
  + 'else console.warn(`Unsupported image type: ${r.type}`)}return p.length>0&&o(p),!0}';

function load() {
  assert.equal(patches.length, 2);
  let source = upstream;
  for (const [before, after] of patches) {
    assert.equal(source.split(before).length, 2, before);
    source = source.replace(before, () => after);
  }
  const context = vm.createContext({ console: { error() {}, warn() {} } });
  vm.runInContext(source, context);
  return context.paste;
}

const counter = () => { let n = 0; return { next: () => ++n }; };
const image = { name: 'image.png', type: 'image/png' };

test('a remounted input box (counter restarts) does not reuse an earlier pasted image name', async () => {
  const paste = load(), names = [], added = [];
  const upload = async name => { names.push(name); return '/uploads/' + name; };
  await paste([image], counter(), upload, files => added.push(...files));
  await paste([image], counter(), upload, files => added.push(...files));
  assert.equal(names.length, 2);
  assert.notEqual(names[0], names[1]);
  for (const name of names) assert.match(name, /^image-[a-z0-9]+-1\.png$/);
  assert.equal(new Set(added).size, 2);
});

test('named clipboard files keep their own name', async () => {
  const paste = load(), names = [];
  await paste([{ name: 'diagram.png', type: 'image/png' }], counter(), async name => { names.push(name); return name; }, () => {});
  assert.deepEqual(names, ['diagram.png']);
});

test('a failed pasted image upload is rethrown so the paste hook can show an error', async () => {
  const paste = load();
  let added = false;
  await assert.rejects(paste([image], counter(), async () => { throw new Error('Upload failed: 409'); }, () => { added = true; }),
    /Upload failed: 409/);
  assert.equal(added, false);
});
