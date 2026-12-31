const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
const guard = fs.readFileSync(require.resolve('./cvat-mask-guard.user.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function bookmark() {
  const link = { removeAttribute() {} };
  vm.runInNewContext(guard, {
    location: { protocol: 'file:' },
    document: { currentScript: { hasAttribute: () => true },
      getElementById: id => id === 'mask-rescue-link' ? link : null },
  });
  return link.href;
}

test('local installer creates a standalone rescue bookmark without injecting the brush handlers', () => {
  const url = bookmark();
  assert.match(url, /^javascript:/);
  const code = decodeURIComponent(url.slice(11));
  assert.doesNotMatch(code, /canvas\.edited|window\.fetch|XMLHttpRequest|\.undo\(|\.reload\(|annotations\.save/);
  assert.match(code, /openRescue\(\)/);
  if (process.env.GITHUB_ACTIONS && process.platform === 'linux') {
    const { execFileSync } = require('node:child_process');
    const { pathToFileURL } = require('node:url');
    const html = execFileSync('google-chrome', ['--headless', '--disable-gpu', '--disable-background-networking',
      '--no-first-run', '--dump-dom', pathToFileURL(require.resolve('./cvat-mask-rescue.html')).href],
    { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(html, /id="mask-rescue-link"[^>]+href="javascript:/);
    assert.doesNotMatch(html, /<p id="mask-rescue-missing"/);
  }
});

function fixture(saved = true) {
  const calls = [], prompts = [], events = [];
  const zero = [0, 0, 0, 0], valid = [0, 4, 2, 3, 3, 4];
  const item = { clientID: 93, frame: 1114, label_id: 684, source: 'manual', type: 'mask', points: [...zero] };
  if (saved) item.id = 31;
  const target = { clientID: 93, frame: 1114, label: { id: 684 }, shapeType: 'mask', objectType: 'shape',
    source: 'manual', points: [...zero], serverID: item.id ?? null, zOrder: 0,
    async save() { calls.push('save'); item.points = [...this.points]; return this; },
    async delete(frame, force) { calls.push(['delete', frame, force]); job.shapes = job.shapes.filter(s => s !== item); return true; } };
  const remote = { id: 31, type: 'mask', label_id: 684, frame: 1114, points: [...valid] };
  const job = { id: 17, labels: [{ id: 684, name: 'person' }],
    shapes: [item, { ...item, clientID: 94, id: 32, points: [...valid] }, { ...item, type: 'rectangle' }],
    annotations: {
      async export() { return { shapes: structuredClone(job.shapes) }; },
      async get() { return [target]; },
    }, actions: { async get() { return { undo: [] }; } } };
  const ann = { job: { instance: job }, annotations: { states: [{ ...target, points: [...zero] }] },
    player: { frame: { number: 1114, data: { width: 40, height: 30 } } } };
  const store = { getState: () => ({ annotation: ann }), dispatch: action => events.push(action.type) };
  const root = { '__reactContainer$test': { memoizedProps: { store } } };
  const nodes = [];
  function make(tag) {
    const el = { tag, style: {}, children: [], isConnected: false, textContent: '',
      setAttribute() {}, appendChild(n) { n.isConnected = true; this.children.push(n); },
      append(...children) { for (const n of children) this.appendChild(n); },
      replaceChildren() { this.children = []; }, remove() { this.isConnected = false; },
      before(n) { n.isConnected = true; n.parentElement = this.parentElement; n.nextElementSibling = this; },
      getBoundingClientRect() { return { bottom: 60 }; } };
    nodes.push(el);
    return el;
  }
  const fullscreen = make('button');
  fullscreen.parentElement = make('div');
  const cvat = { config: { removeUnderlyingMaskPixels: { enabled: false } },
    server: { async request(url, config) {
      calls.push([url, config.method]);
      return { data: { shapes: [remote] } };
    } } };
  const sandbox = { document: { body: make('body'), readyState: 'complete',
    querySelector: sel => sel === '#root' ? root : sel.includes('fullscreen') ? fullscreen : null,
    getElementById: id => nodes.find(n => n.id === id && n.isConnected),
    createElement: make, createElementNS: (_, tag) => make(tag), addEventListener() {} },
    cvat, window: { confirm(message) { prompts.push(message); return true; } },
    location: { origin: 'http://10.43.2.12:8080', pathname: '/tasks/8/jobs/17' },
    setInterval() {}, alert: m => calls.push(m) };
  return { sandbox, target, ann, job, item, remote, valid, events, calls, prompts, nodes,
    button: text => nodes.findLast(n => n.tag === 'button' && n.textContent === text),
    async open() { vm.runInNewContext(decodeURIComponent(bookmark().slice(11)), sandbox); await tick(); } };
}

test('an already-open job scans all frames without reads from the server, saves or deletes', async () => {
  const a = fixture(false);
  a.ann.player.frame.number = 1100;
  a.ann.annotations.states = [];
  await a.open();
  assert.ok(a.nodes.some(n => n.textContent.includes('Frame 1114 · #93 · person')));
  assert.ok(a.button('Bỏ mask mới rỗng'));
  await a.button('Bỏ mask mới rỗng').onclick();
  assert.equal(a.prompts.length, 0);
  assert.deepEqual(a.calls, []);
  await a.button('EN').onclick();
  assert.ok(a.button('Discard empty draft mask'));
});

test('installed userscript opens the same scan from the toolbar without changing the draft', async () => {
  const a = fixture(false);
  vm.runInNewContext(guard, a.sandbox);
  a.sandbox.document.getElementById('cvat-mask-guard-button').onclick();
  a.button('Cứu mask · Quét cả job').onclick();
  await tick();
  assert.ok(a.button('Bỏ mask mới rỗng'));
  assert.deepEqual(a.calls, []);
});

test('only the selected, still empty manual draft can be discarded, with confirmation', async () => {
  const a = fixture(false);
  await a.open();
  const discard = a.button('Bỏ mask mới rỗng');
  const accept = a.sandbox.window.confirm;
  a.sandbox.window.confirm = () => false;
  await discard.onclick();
  assert.deepEqual(a.calls, []);
  a.sandbox.window.confirm = accept;
  await discard.onclick();
  assert.deepEqual(a.calls, [['delete', 1114, false]]);
  assert.deepEqual(a.events, ['REMOVE_OBJECT_SUCCESS']);
  assert.equal(a.prompts.length, 1);
  assert.equal(a.job.shapes.length, 2);
});

test('a saved mask is restored by server ID, frame and label, only locally', async () => {
  const a = fixture();
  await a.open();
  assert.ok(!a.button('Bỏ mask mới rỗng'));
  assert.deepEqual(a.calls, []);
  await a.button('Khôi phục bản đã lưu').onclick();
  assert.deepEqual(a.calls, [['/api/jobs/17/annotations', 'get'], 'save']);
  assert.deepEqual(a.events, ['UPDATE_ANNOTATIONS_SUCCESS']);
  assert.deepEqual([...a.target.points], a.valid);
  assert.equal(a.prompts.length, 1);
});

test('wrong IDs, unsafe shapes, active edits, changed jobs and stale data cannot be overwritten', async () => {
  for (const change of [
    a => a.remote.id++, a => a.remote.frame++, a => a.remote.label_id++,
    a => { a.remote.type = 'rectangle'; }, a => { a.remote.points = [0, 0, 0, 0]; },
    a => { a.remote.points = [0, 4, 40, 3, 41, 4]; },
    a => { a.ann.annotations.states[0].lock = true; }, a => { a.ann.annotations.states[0].hidden = true; },
    a => { a.sandbox.cvat.config.removeUnderlyingMaskPixels.enabled = true; },
    a => { a.ann.job.instance = { ...a.job }; }, a => { a.ann.editing = { objectState: {} }; },
    a => { a.target.points = a.valid; }, a => { a.target.serverID = null; },
    a => { a.sandbox.window.confirm = () => false; },
    a => { a.job.annotations.get = async () => { a.ann.player.frame.number++; return [a.target]; }; },
  ]) {
    const a = fixture();
    await a.open();
    change(a);
    await a.button('Khôi phục bản đã lưu').onclick();
    assert.ok(!a.calls.includes('save'), String(change));
    assert.deepEqual(a.events, []);
  }
});

test('thin masks, valid masks and unsupported hosts never offer destructive recovery', async () => {
  const a = fixture(false);
  a.item.points = [0, 2, 0, 0, 1, 0];
  await a.open();
  assert.ok(!a.button('Bỏ mask mới rỗng'));
  assert.ok(!a.button('Khôi phục bản đã lưu'));
  const b = fixture();
  b.sandbox.location.origin = 'https://example.org';
  await b.open();
  assert.equal(b.calls.length, 1);
  assert.ok(!b.sandbox.document.getElementById('cvat-mask-rescue'));
});
