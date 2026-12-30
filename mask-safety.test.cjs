const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

const script = fs.readFileSync(require('node:path').join(__dirname, 'cvat-shortcuts.user.js'), 'utf8');
const source = script.slice(0, script.indexOf('  // Chặn chọn chữ vô tình')) + `
  cachedReduxStore = store;
  globalThis.api = { planFrame, planEdit, runMaskAction, startFinish, cancelPendingFinish, snapshot,
    isMaskOverlapAllowed, settings: antispillSettings };
})();`;

function load(saved) {
  const location = { origin: 'https://app.cvat.ai', pathname: '/tasks/2/jobs/3' };
  const messages = [];
  const prompts = [];
  const listeners = new Map();
  class Element {
    closest(selector) { return selector === '.cvat-brush-tools-finish' ? this : null; }
    getAttribute() { return null; }
  }
  const annotation = { annotations: { states: [] }, player: { frame: { number: 1 } }, job: {
    instance: { id: 3, annotations: { get: async () => annotation.annotations.states }, actions: { get: async () => [] } },
  }};
  const sandbox = {
    store: { getState: () => ({ annotation }), dispatch() {} }, location,
    Element, HTMLElement: Element, isVisible: () => true,
    window: { addEventListener(name, listener) { listeners.set(name, listener); },
      confirm(t) { prompts.push(t); return true; } },
    document: { addEventListener(name, listener, capture) { if (capture) listeners.set(name, listener); },
      querySelectorAll: selector => selector === '.cvat-brush-tools-toolbox' ? [new Element()] : [],
      getElementById: () => ({ appendChild(el) { messages.push(el.textContent); } }),
      createElement: () => ({ style: {} }) },
    localStorage: { getItem: () => JSON.stringify(saved || null) },
    setTimeout(callback, ms) { if (ms === 100) queueMicrotask(callback); },
  };
  vm.runInNewContext(source, sandbox);
  return { ...sandbox.api, annotation, messages, prompts, window: sandbox.window,
    finish(via) {
      if (via === 'click') listeners.get('click')({ target: new Element() });
      else listeners.get('keydown')({ code: 'KeyN', key: 'n', target: new Element() });
    },
    edited(state, points) { listeners.get('canvas.edited')?.({ detail: { state, points } }); },
    set(...states) { annotation.annotations.states = states; } };
}

let uid = 0;
function mask(name, size, x = 0, opts = {}) {
  const id = ++uid;
  return { clientID: id, serverID: id, frame: 1, label: { name }, shapeType: 'mask',
    points: [0, size, x, 0, x + size - 1, 0], saved: 0, async save() { this.saved++; }, ...opts };
}

test('never hooks network requests or observes arbitrary store changes', () => {
  assert.doesNotMatch(script, /XMLHttpRequest|window\.fetch|\/annotations\?action|store\.subscribe\(/);
  assert.doesNotMatch(script, /\.hidden\s*=(?!=)/);
});

test('mandatory head/person and vehicle defaults, stable saved pair deletions', () => {
  const a = load();
  for (const car of ['car', 'bus', 'van', 'truck', 'vehicle']) {
    for (const label of ['head', 'person', 'licenseplate']) assert.ok(a.isMaskOverlapAllowed(label, car));
  }
  assert.ok(a.isMaskOverlapAllowed('motorbike', 'Head'));
  assert.ok(a.isMaskOverlapAllowed('head', 'bicycle'));
  assert.ok(load({ allowedPairs: [] }).isMaskOverlapAllowed('person', 'bus'));
  const b = load({ allowedPairs: [], rulesVersion: 2 });
  assert.ok(b.isMaskOverlapAllowed('Head', 'person'));
  assert.equal(b.isMaskOverlapAllowed('bus', 'person'), false);
  assert.equal(a.planEdit([mask('car', 24)], mask('person', 100)).edits.length, 0);
});

test('99%, 100% and combined 64% cuts are rejected before any save', () => {
  const a = load();
  const road = mask('road', 100);
  for (const n of [99, 100]) assert.equal(a.planEdit([mask('car', n)], road).edits.length, 0);
  const cars = [mask('car', 40), mask('car', 24, 40)];
  assert.equal(a.planEdit(cars, road).edits.length, 0);
  assert.equal(a.planFrame([...cars, road], false).edits.length, 0);
  assert.equal(a.planEdit([cars[0]], road).edits[0].removed, 40);
  assert.equal(road.points[1], 100);
});

test('a reused mask only cuts with added pixels, never on pure erase', () => {
  const a = load();
  const car = mask('car', 30);
  const old = a.snapshot(car);
  car.points = mask('car', 33).points;
  const road = mask('road', 100);
  assert.equal(a.planEdit([road], car, old).edits[0].removed, 3);
  a.settings.mode = 'cut_others';
  assert.equal(a.planEdit([road], car, old).edits[0].removed, 3);
  car.points = mask('car', 29).points;
  assert.equal(a.planEdit([road], car, old).edits.length, 0);
});

test('does not overwrite hidden, locked, outside, missing-label or malformed masks', () => {
  const a = load({ mode: 'cut_others' });
  for (const opts of [{ lock: true }, { hidden: true }, { outside: true }, { label: {} },
    { label: { name: 'label_10' } }, { points: [0, 80, 0, 0, 99, 0] }]) {
    assert.equal(a.planEdit([mask('road', 100, 0, opts)], mask('car', 30)).edits.length, 0);
  }
});

test('only frame alignment requires 80% and enforces the hard cut limit for heads', async () => {
  const a = load({ fitHead: true });
  const head = mask('head', 100);
  const person = mask('person', 79);
  a.set(head, person);
  await a.runMaskAction('heads');
  assert.equal(head.saved, 0);
  assert.match(a.messages.join(' '), /80%/);
  person.points = mask('person', 80).points;
  a.settings.maxCutPercent = 10;
  await a.runMaskAction('heads');
  assert.equal(head.saved, 0);
  assert.equal(a.prompts.length, 0);
  a.settings.maxCutPercent = 40;
  const confirm = a.window.confirm;
  a.window.confirm = text => { a.prompts.push(text); return false; };
  await a.runMaskAction('heads');
  assert.match(a.prompts[0], /20\/100 px/);
  assert.equal(head.saved, 0);
  assert.equal(head.points[1], 100);
  a.window.confirm = confirm;
  await a.runMaskAction('heads');
  assert.equal(a.prompts.length, 2);
  assert.equal(head.saved, 1);
  assert.deepEqual([...head.points], person.points);
  assert.equal(person.saved, 0);
});

test('both paths require a clear lead and matching group, with no second pass', () => {
  const a = load({ fitHead: true });
  const head = mask('head', 100);
  for (const peers of [[mask('person', 55), mask('person', 45, 55)],
    [mask('person', 90), mask('person', 82)], [mask('person', 90, 0, { hidden: true })]]) {
    assert.equal(a.planEdit(peers, head).edits.length, 0);
    assert.equal(a.planFrame([head, ...peers], true).edits.length, 0);
  }
  const body = mask('person', 80, 20);
  const edits = a.planEdit([body, mask('road', 10, 20)], head).edits;
  assert.equal(edits.length, 1);
  assert.deepEqual([...edits[0].next], [0, 80, 20, 0, 99, 0]);
  head.group = { id: 2 };
  assert.equal(a.planEdit([body], head).edits.length, 0);
  assert.equal(a.planFrame([head, body], true).edits.length, 0);
});

test('a newly drawn head fits without prompting even when the cut exceeds 40%', async () => {
  for (const [via, overlap] of [['click', 79], ['n', 65], ['click', 60], ['n', 59], ['click', 10]]) {
    const a = load({ fitHead: true, mode: 'off' });
    const head = mask('head', 100, 0, { serverID: undefined });
    const person = mask('person', overlap);
    a.set(person);
    a.finish(via);
    a.set(person, head);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(a.prompts.length, 0);
    assert.equal(head.saved, 1);
    assert.deepEqual([...head.points], person.points);
    assert.equal(person.saved, 0);
  }
});

test('manual head edits bypass both cut thresholds and undo restores the brush result', async () => {
  for (const [overlap, limit] of [[79, 10], [59, 40], [30, 40], [10, 40], [30, 100]]) {
    for (const [mode, via, initialSize] of [
      ['off', 'click', 110], ['off', 'n', 90], ['clip_new', 'click', 90], ['cut_others', 'n', 110],
    ]) {
      const a = load({ fitHead: true, maxCutPercent: limit, mode });
      const head = mask('head', initialSize);
      const person = mask('person', overlap);
      const peer = mask('head', 100);
      a.set(head, person, peer);
      const stroke = mask('head', 100).points;
      a.finish(via);
      a.edited(head, stroke);
      head.points = [...stroke];
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(a.prompts.length, 0);
      assert.equal(head.saved, 1);
      assert.deepEqual([...head.points], person.points);
      await a.runMaskAction('undo');
      assert.deepEqual([...head.points], stroke);
      assert.equal(person.saved + peer.saved, 0);
    }
  }
});

test('the manual head exception cannot silently trim another mask in Overwrite', async () => {
  const a = load({ fitHead: true, mode: 'cut_others', maxCutPercent: 100 });
  const road = mask('road', 100);
  const car = mask('car', 60, 0, { serverID: undefined });
  a.window.confirm = text => { a.prompts.push(text); return false; };
  a.set(road);
  a.finish('click');
  a.set(road, car);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.prompts.length, 1);
  assert.match(a.prompts[0], /60\/100 px/);
  assert.equal(road.saved + car.saved, 0);
});

test('manual preview, cancellation, undo and no automatic hiding', async () => {
  const a = load();
  const road = mask('road', 100);
  const locked = mask('head', 10, 200, { lock: true });
  a.set(road, mask('car', 25), mask('person', 100, 10), locked);
  const confirm = a.window.confirm;
  a.window.confirm = () => false;
  await a.runMaskAction('clean');
  assert.equal(road.saved, 0);
  a.set(road, mask('car', 25), locked);
  a.window.confirm = confirm;
  await a.runMaskAction('clean');
  assert.match(a.prompts[0], /25\/100/);
  assert.equal(road.points[1], 75);
  await a.runMaskAction('undo');
  assert.equal(road.points[1], 100);
  assert.equal(road.saved, 2);
  assert.equal(locked.hidden, undefined);
});

test('refuses stale undo after frame, job, ID, lock or geometry changes', async () => {
  for (const change of [
    a => a.annotation.player.frame.number++,
    a => { a.annotation.job.instance = { ...a.annotation.job.instance }; },
    (_, road) => road.serverID++,
    (_, road) => { road.lock = true; },
    (_, road) => { road.points = mask('road', 12).points; },
  ]) {
    const a = load();
    const road = mask('road', 100);
    a.set(road, mask('car', 30));
    await a.runMaskAction('clean');
    change(a, road);
    await a.runMaskAction('undo');
    assert.equal(road.saved, 1);
  }
});

test('partial failure only records completed saves for undo', async () => {
  const a = load();
  const first = mask('road', 100);
  const bad = mask('road', 100, 0, { async save() { throw new Error('failed'); } });
  a.set(first, bad, mask('car', 30));
  await a.runMaskAction('clean');
  assert.equal(first.points[1], 70);
  assert.equal(bad.points[1], 100);
  await a.runMaskAction('undo');
  assert.equal(first.points[1], 100);
});

test('finish handles one new mask and aborts if canceled or multiple masks change', async () => {
  for (const mode of ['single', 'many', 'cancel']) {
    const a = load();
    const car = mask('car', 20);
    const road = mask('road', 100, 0, { serverID: undefined });
    a.set(car);
    const ticket = { cancelled: false };
    const result = a.runMaskAction('finish', ticket);
    a.set(car, road);
    if (mode === 'many') a.set(car, road, mask('house', 40));
    if (mode === 'cancel') ticket.cancelled = true;
    await result;
    assert.equal(road.saved, mode === 'single' ? 1 : 0);
  }
});

test('finishing an erase-only head edit fits remaining pixels and undo keeps the manual erasure', async () => {
  for (const mode of ['off', 'clip_new', 'cut_others']) {
    const a = load({ mode, fitHead: true });
    const head = mask('head', 100);
    const person = mask('person', 75);
    const peer = mask('head', 95);
    a.set(head, person, peer);
    a.annotation.annotations.activatedStateID = head.clientID;
    const done = a.runMaskAction('finish', {});
    const erased = [0, 10, 5, 85, 0, 0, 99, 0];
    head.points = [...erased];
    await done;
    assert.deepEqual([...head.points], [0, 10, 5, 60, 0, 0, 74, 0]);
    assert.equal(a.prompts.length, 0);
    assert.equal(head.saved, 1);
    assert.equal(person.saved + peer.saved, 0);
    await a.runMaskAction('undo');
    assert.deepEqual([...head.points], erased);
  }
});

test('a native mask edit identifies the edited head even when hover is elsewhere', async () => {
  for (const via of ['click', 'n', null]) {
    const a = load({ fitHead: true });
    const head = mask('head', 100);
    const person = mask('person', 70);
    a.set(head, person);
    a.annotation.annotations.activatedStateID = person.clientID;
    if (via) a.finish(via);
    const after = mask('head', 98).points;
    a.edited(head, after);
    head.points = after;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(head.saved, 1);
    assert.equal(person.saved, 0);
    assert.deepEqual([...head.points], person.points);
  }
});

test('an edit must match the explicit head and final geometry before fitting', async () => {
  for (const scenario of ['off', 'different head', 'different result', 'locked', 'cancel', 'unchanged', 'frame']) {
    const a = load({ fitHead: scenario !== 'off' });
    const first = mask('head', 100);
    const other = mask('head', 100);
    const person = mask('person', 90);
    a.set(first, other, person);
    const after = mask('head', 95).points;
    a.startFinish();
    a.edited(first, after);
    if (scenario === 'different head') other.points = after;
    else if (scenario === 'different result') first.points = mask('head', 97).points;
    else if (scenario !== 'unchanged') first.points = after;
    if (scenario === 'locked') first.lock = true;
    if (scenario === 'cancel') a.cancelPendingFinish();
    if (scenario === 'frame') a.annotation.player.frame.number++;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(first.saved + other.saved + person.saved, 0, scenario);
  }
});

test('matches the canvas edit after CVAT trims empty borders from its RLE', async () => {
  const a = load({ fitHead: true });
  // The edited 10x2 mask starts at (11, 21), with an erased pixel in the top row.
  const head = mask('head', 1, 0, { points: [0, 24, 10, 21, 21, 22] });
  const person = mask('person', 1, 0, { points: [0, 18, 11, 21, 19, 22] });
  a.set(head, person);
  a.startFinish();
  // Canvas has a 12x4 padded box; the stored mask contains the same 19 pixels.
  a.edited(head, [13, 4, 1, 5, 2, 10, 13, 10, 20, 21, 23]);
  head.points = [0, 4, 1, 15, 11, 21, 20, 22];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(head.saved, 1, a.messages.join(' '));
  assert.deepEqual([...head.points], [0, 4, 1, 13, 11, 21, 19, 22]);
  assert.equal(person.saved, 0);
  await a.runMaskAction('undo');
  assert.deepEqual([...head.points], [0, 4, 1, 15, 11, 21, 20, 22]);
});

test('a finishing event for an already committed head still triggers a single fit', async () => {
  const a = load({ fitHead: true, mode: 'off' });
  const head = mask('head', 98);
  const person = mask('person', 90);
  a.set(head, person);
  a.edited(head, [...head.points]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(head.saved, 1);
  assert.deepEqual([...head.points], person.points);
});

test('equal box and area with different erased pixels must be rejected and explained', async () => {
  const a = load({ fitHead: true });
  const head = mask('head', 100);
  a.set(head, mask('person', 90));
  a.edited(head, [0, 22, 1, 77, 0, 0, 99, 0]);
  head.points = [0, 23, 1, 76, 0, 0, 99, 0];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(head.saved, 0);
  assert.match(a.messages.join(' '), /Khớp đầu/);
});

test('existing head finishes explain missing, ambiguous, one-pixel and complete matches', async () => {
  for (const people of [[], [mask('person', 90), mask('person', 89)],
    [mask('person', 30), mask('person', 26)], [mask('person', 1)], [mask('person', 100)]]) {
    const a = load({ fitHead: true });
    const head = mask('head', 100);
    a.set(head, ...people);
    a.edited(head, [...head.points]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(head.saved, 0);
    assert.equal(a.prompts.length, 0);
    assert.match(a.messages.join(' '), /Khớp đầu/);
    assert.doesNotMatch(a.messages.join(' '), /80%/);
  }
});
