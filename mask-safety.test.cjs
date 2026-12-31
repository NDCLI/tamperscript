const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');
require('./mask-rescue.test.cjs');
const { maskProblem, recoveryKey } = require('./cvat-mask-guard.user.js');

const script = fs.readFileSync(require('node:path').join(__dirname, 'cvat-shortcuts.user.js'), 'utf8');
const source = script.slice(0, script.indexOf('  // Chặn chọn chữ vô tình')) + `
  cachedReduxStore = store;
  globalThis.api = { planFrame, planEdit, runMaskAction, startFinish, cancelPendingFinish, snapshot,
    isMaskOverlapAllowed, settings: antispillSettings };
})();`;

function load(saved, origin = 'https://app.cvat.ai') {
  let stored = saved ? { rulesVersion: 3, ...saved } : null;
  const location = { origin, pathname: '/tasks/2/jobs/3' };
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
    localStorage: { getItem: () => JSON.stringify(stored), setItem(key, value) { stored = JSON.parse(value); } },
    setTimeout(callback, ms) { if (ms === 100) queueMicrotask(callback); },
  };
  vm.runInNewContext(source, sandbox);
  return { ...sandbox.api, annotation, messages, prompts, window: sandbox.window,
    stored: () => stored,
    drawn(points) { listeners.get('canvas.drawn')({ detail: { state: { shapeType: 'mask', points } } }); },
    finish(via) {
      if (via === 'click') listeners.get('click')({ target: new Element() });
      else listeners.get('keydown')({ code: 'KeyN', key: 'n', target: new Element() });
    },
    edited(state, points) { listeners.get('canvas.edited')?.({ detail: { state, points } }); },
    set(...states) { annotation.annotations.states = states; } };
}

let uid = 0;
test('recovery identity includes job, frame, client, server and label', () => {
  const state = { shapeType: 'mask', clientID: 4, serverID: 9, label: { id: 3 } };
  const key = recoveryKey(1, 2, state);
  for (const other of [recoveryKey(2, 2, state), recoveryKey(1, 3, state),
    recoveryKey(1, 2, { ...state, clientID: 5 }), recoveryKey(1, 2, { ...state, serverID: 8 }),
    recoveryKey(1, 2, { ...state, label: { id: 7 } })]) assert.notEqual(key, other);
  assert.equal(recoveryKey(1, 2, { ...state, label: null }), null);
});

test('automatic recovery only restores a known invalid mask in the same frame', async () => {
  const handlers = new Map();
  let timer;
  const valid = [0, 4, 0, 0, 1, 1];
  const state = { shapeType: 'mask', clientID: 4, serverID: 9, label: { id: 3 }, points: [...valid],
    saves: 0, async save() { this.saves++; } };
  const ann = { player: { frame: { number: 2 } }, annotations: { states: [state] }, job: {
    instance: { id: 1, annotations: { async get() { return [state]; } }, actions: { async get() { return []; } } },
  } };
  const store = { getState: () => ({ annotation: ann }), dispatch() {} };
  const root = { '__reactContainer$test': { memoizedProps: { store } } };
  const sandbox = {
    location: { pathname: '/tasks/7/jobs/1' },
    document: {
      readyState: 'loading', body: { appendChild() {} },
      addEventListener(name, fn) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); },
      querySelector() { return root; }, getElementById() { return null; },
      createElement() { return { style: {}, setAttribute() {}, remove() {} }; },
    },
    setTimeout(fn, ms) { if (ms === 700) timer = fn; }, clearTimeout() {}, setInterval() {},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./cvat-mask-guard.user.js'), 'utf8'), sandbox);
  handlers.get('canvas.editstart')[0]({ detail: { state } });
  state.points = [0, 0, 0, 0];
  const finish = () => {
    for (const fn of handlers.get('canvas.edited')) fn({ type: 'canvas.edited',
      detail: { state, points: valid }, stopImmediatePropagation() {} });
    timer();
  };
  ann.player.frame.number = 3;
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.saves, 0);
  ann.player.frame.number = 2;
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.saves, 1);
  assert.deepEqual([...state.points], valid);
});
test('mask guard rejects empty and single-axis masks while accepting valid RLE', () => {
  assert.match(maskProblem([0, 0, 0, 0]), /Thiếu/);
  assert.match(maskProblem([4, 0, 0, 1, 1]), /rỗng/);
  assert.match(maskProblem([0, 3, 0, 0, 2, 0]), /hàng hoặc cột/);
  assert.match(maskProblem([0, 3, 0, 0, 0, 2]), /hàng hoặc cột/);
  assert.match(maskProblem([0, 5, 0, 0, 1, 1]), /không hợp lệ/);
  assert.match(maskProblem([0, 3, 0, 0, 1, 1]), /không khớp/);
  assert.equal(maskProblem([0, 4, 0, 0, 1, 1]), null);
  assert.equal(maskProblem([1, 2, 1, 0, 0, 1, 1]), null);
  assert.equal(maskProblem([1, 2, 1, 2, 3, 3, 4]), null);
});

test('internal automatic cuts never save a single remaining row or column', () => {
  const a = load({ mode: 'clip_new' }, 'http://10.43.2.147:8080');
  const road = mask('road', 1, 0, { points: [0, 100, 0, 0, 9, 9] });
  const car = mask('car', 1, 0, { points: [0, 90, 0, 0, 9, 8] });
  const plan = a.planEdit([car], road);
  assert.equal(plan.edits.length, 0);
  assert.match(plan.warnings.join(' '), /quá mỏng/);
  car.points = [0, 80, 0, 0, 9, 7];
  assert.equal(a.planEdit([car], road).edits.length, 1);
});

test('guard stops only invalid mask completions without changing their data', () => {
  const listeners = new Map();
  const body = { appendChild() {} };
  const sandbox = {
    document: {
      body, readyState: 'loading',
      addEventListener(name, fn) { listeners.set(name, fn); },
      getElementById() { return null; },
      createElement() { return { style: {}, setAttribute() {}, remove() {} }; },
    },
    setInterval() {}, setTimeout() {}, clearTimeout() {},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./cvat-mask-guard.user.js'), 'utf8'), sandbox);
  for (const [type, shapeType, points, expected] of [
    ['canvas.drawn', 'mask', [0, 0, 0, 0], true],
    ['canvas.edited', 'mask', [0, 3, 0, 0, 2, 0], true],
    ['canvas.edited', 'mask', [0, 4, 0, 0, 1, 1], false],
    ['canvas.drawn', 'polygon', [], false],
  ]) {
    let stopped = false;
    const original = [...points];
    listeners.get(type)({ type, detail: { state: { shapeType, points }, points },
      stopImmediatePropagation() { stopped = true; } });
    assert.equal(stopped, expected);
    assert.deepEqual(points, original);
  }
});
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
  assert.ok(load({ rulesVersion: 1, allowedPairs: [] }).isMaskOverlapAllowed('person', 'bus'));
  const b = load({ allowedPairs: [], rulesVersion: 2 });
  assert.ok(b.isMaskOverlapAllowed('Head', 'person'));
  assert.equal(b.isMaskOverlapAllowed('bus', 'person'), false);
  assert.equal(a.planEdit([mask('car', 24)], mask('person', 100)).edits.length, 0);
});

test('automatic settings start enabled, migrate once and respect later opt-outs', () => {
  const fresh = load();
  const upgraded = load({ rulesVersion: 2, fitHead: false, mode: 'off', applySameLabel: false,
    maxCutPercent: 75, allowedPairs: ['bike|bus'] });
  for (const a of [fresh, upgraded]) {
    assert.equal(a.settings.fitHead, true);
    assert.equal(a.settings.applySameLabel, true);
    assert.equal(a.settings.mode, 'clip_new');
  }
  assert.equal(upgraded.stored().rulesVersion, 3);
  assert.equal(upgraded.stored().maxCutPercent, 75);
  assert.equal(upgraded.isMaskOverlapAllowed('bus', 'person'), false);
  assert.equal(upgraded.isMaskOverlapAllowed('bus', 'bike'), true);
  assert.equal(load({ rulesVersion: 2, mode: 'cut_others' }).settings.mode, 'cut_others');
  const disabled = load({ ...upgraded.stored(), fitHead: false, mode: 'off', applySameLabel: false });
  assert.equal(disabled.settings.fitHead, false);
  assert.equal(disabled.settings.mode, 'off');
  assert.equal(disabled.isMaskOverlapAllowed('bus', 'bus'), true);
});

test('only frame actions enforce cut limits and no action erases the entire mask', () => {
  const a = load();
  const road = mask('road', 100);
  assert.equal(a.planEdit([mask('car', 100)], road).edits.length, 0);
  assert.equal(a.planEdit([mask('car', 99)], road).edits[0].removed, 99);
  for (const n of [99, 100]) assert.equal(a.planFrame([road, mask('car', n)], false).edits.length, 0);
  const cars = [mask('car', 40), mask('car', 24, 40)];
  assert.equal(a.planEdit(cars, road).edits[0].removed, 64);
  assert.equal(a.planFrame([...cars, road], false).edits.length, 0);
  assert.equal(a.planEdit([cars[0]], road).edits[0].removed, 40);
  assert.equal(road.points[1], 100);
});

test('erase-only edits clean up a single preexisting overlap with the same label', async () => {
  for (const mode of ['clip_new', 'cut_others']) {
    const a = load({ mode, maxCutPercent: 5 });
    const car = mask('car', 12);
    const peer = mask('car', 10, 9);
    a.set(car, peer);
    a.annotation.annotations.activatedStateID = peer.clientID;
    const erased = mask('car', 10).points;
    a.edited(car, erased);
    car.points = [...erased];
    await new Promise(resolve => setImmediate(resolve));
    const target = mode === 'clip_new' ? car : peer;
    assert.equal(target.saved, 1);
    assert.equal(target.points[1], 9);
    assert.equal(car.saved + peer.saved, 1);
    assert.equal(a.prompts.length, 0);
    await a.runMaskAction('undo');
    assert.deepEqual([...car.points], erased);
    assert.deepEqual([...peer.points], [0, 10, 9, 0, 18, 0]);
  }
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

test('a close race between two people leaves the head intact in brush and frame actions', () => {
  const a = load({ fitHead: true });
  const head = mask('head', 100);
  for (const peers of [[mask('person', 55), mask('person', 45, 55)],
    [mask('person', 90), mask('person', 89)]]) {
    const plan = a.planEdit(peers, head);
    assert.equal(plan.edits.length, 0);
    assert.match(plan.warnings.join(' '), /Chưa xác định/);
    assert.equal(a.planFrame([head, ...peers], true).edits.length, 0);
  }
  assert.equal(a.planEdit([mask('person', 90, 0, { hidden: true })], head).edits.length, 0);
  const body = mask('person', 80, 20);
  const edits = a.planEdit([body, mask('road', 10, 20)], head).edits;
  assert.equal(edits.length, 1);
  assert.deepEqual([...edits[0].next], [0, 70, 30, 0, 99, 0]);
  head.group = { id: 2 };
  assert.equal(a.planEdit([body], head).edits.length, 0);
  assert.equal(a.planFrame([head, body], true).edits.length, 0);
});

test('a clear match fits without prompting even when the cut exceeds 40%', async () => {
  for (const [via, overlap] of [['click', 79], ['n', 65], ['click', 60], ['n', 59], ['click', 51]]) {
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

test('explicitly grouped head edits bypass both cut thresholds and undo restores the brush result', async () => {
  for (const [overlap, limit] of [[79, 10], [59, 40], [30, 40], [10, 40], [30, 100]]) {
    for (const [mode, via, initialSize] of [
      ['off', 'click', 110], ['off', 'n', 90], ['clip_new', 'click', 90], ['cut_others', 'n', 110],
    ]) {
      const a = load({ fitHead: true, applySameLabel: false, maxCutPercent: limit, mode });
      const head = mask('head', initialSize, 0, { group: { id: 7 } });
      const person = mask('person', overlap, 0, { group: { id: 7 } });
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

test('Overwrite handles several large cuts without prompting and undoes them together', async () => {
  const a = load({ mode: 'cut_others', maxCutPercent: 5 });
  const road = mask('road', 100);
  const wall = mask('wall', 62);
  const car = mask('car', 60, 0, { serverID: undefined });
  a.set(road, wall);
  a.finish('click');
  a.drawn(car.points);
  a.set(road, wall, car);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.prompts.length, 0);
  assert.equal(road.points[1], 40);
  assert.equal(wall.points[1], 2);
  assert.equal(car.saved, 0);
  await a.runMaskAction('undo');
  assert.equal(road.points[1], 100);
  assert.equal(wall.points[1], 62);
});

function rectangle(name, x, y, width, height, opts = {}) {
  return mask(name, 1, 0, { points: [0, width * height, x, y, x + width - 1, y + height - 1], ...opts });
}

test('head first: a graze never clips either head, then drawing the right person fits just the new head', async () => {
  for (const mode of ['clip_new', 'cut_others', 'off']) {
    for (const withHead of [false, true]) {
      const a = load({ mode, maxCutPercent: 5 }, 'http://10.43.2.147:8080');
      const neighbor = rectangle('person', 0, 0, 10, 24);
      const peers = withHead ? [neighbor, rectangle('head', 0, 0, 10, 10)] : [neighbor];
      const head = rectangle('head', 8, 0, 10, 10, { serverID: undefined });
      const original = [...head.points];
      a.set(...peers);
      a.drawn(head.points);
      a.set(...peers, head);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(head.saved, 0, mode);
      assert.deepEqual([...head.points], original);
      assert.match(a.messages.join(' '), /Giữ nguyên đầu/);
      assert.ok(peers.every(s => !s.saved));

      const person = rectangle('person', 10, 0, 10, 24, { serverID: undefined });
      a.drawn(person.points);
      a.set(...peers, head, person);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(head.saved, 1, mode);
      assert.deepEqual([...head.points], [0, 80, 10, 0, 17, 9]);
      assert.ok([...peers, person].every(s => !s.saved));
      assert.equal(a.prompts.length, 0);
      await a.runMaskAction('undo');
      assert.deepEqual([...head.points], original);
    }
  }
});

test('a weak match on edit keeps the manual stroke, including when the neighbor is edited last', async () => {
  for (const mode of ['clip_new', 'cut_others', 'off']) {
    for (const editHead of [true, false]) {
      const a = load({ mode }, 'http://10.43.2.12:8080');
      const head = rectangle('head', 8, 0, 10, 10);
      const person = rectangle('person', 0, 0, 10, 24);
      const target = editHead ? head : person;
      const stroke = editHead ? [0, 90, 8, 0, 16, 9] : [0, 220, 0, 0, 9, 21];
      a.set(head, person);
      a.edited(target, stroke);
      target.points = [...stroke];
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(head.saved + person.saved, 0);
      assert.deepEqual([...target.points], stroke);
      assert.equal(a.prompts.length, 0);
    }
  }
});

test('a person cannot take a second ungrouped head, even if its existing head is locked and farther away', () => {
  for (const mode of ['clip_new', 'cut_others', 'off']) {
    const a = load({ mode }, 'http://10.43.2.12:8080');
    const person = rectangle('person', 0, 0, 20, 30);
    const head = rectangle('head', 14, 0, 10, 10);
    for (const lock of [false, true]) {
      const owned = rectangle('head', 0, 0, 10, 10, { lock });
      for (const target of [head, person]) {
        const plan = a.planEdit([person, owned, head], target);
        assert.equal(plan.edits.length, 0);
        assert.match(plan.status, /đã có đầu khác/);
      }
    }
  }
});

test('unmatched heads do not fall through to same-label cleanup or erase the neighboring head', () => {
  for (const mode of ['clip_new', 'cut_others']) {
    const a = load({ mode });
    const head = rectangle('head', 5, 0, 10, 10);
    const peer = rectangle('head', 0, 0, 10, 10);
    const left = rectangle('person', 0, 0, 10, 20);
    const right = rectangle('person', 10, 0, 10, 20);
    for (const people of [[], [left], [left, right]]) {
      assert.equal(a.planEdit([head, peer, ...people], head).edits.length, 0);
    }
    const disabled = load({ mode, fitHead: false });
    assert.equal(disabled.planEdit([head, peer], head).edits.length, 1);
  }
});

test('a clear match still cannot turn either head into a sliver during same-label cleanup', () => {
  const head = rectangle('head', 0, 0, 10, 10);
  const person = rectangle('person', 0, 0, 8, 20);
  const preserve = load({ mode: 'clip_new' });
  // The person covers 80 px, then an overlapping larger head would take 40 more.
  for (const x of [4, 0]) {
    const large = rectangle('head', x, 0, 20, 10);
    const plan = preserve.planEdit([large, person, head], head);
    assert.equal(plan.edits.length, 0);
    assert.equal(plan.warnings.length, 1);
  }
  const overwrite = load({ mode: 'cut_others' });
  head.group = person.group = { id: 7 };
  const small = rectangle('head', 5, 0, 5, 10);
  const plan = overwrite.planEdit([head, person, small], head);
  assert.equal(plan.edits.length, 1);
  assert.equal(plan.edits[0].clientID, head.clientID);
  assert.equal(plan.warnings.length, 1);
});

test('head matching counts painted pixels, not shared bounding boxes or padded empty rows', () => {
  const a = load({ mode: 'clip_new' }, 'http://10.43.2.12:8080');
  const head = rectangle('head', 10, 20, 10, 10);
  const body = rectangle('person', 10, 20, 10, 10);
  body.points = [80, 20, 10, 20, 19, 29];
  assert.equal(a.planEdit([body, head], head).edits.length, 0);
  head.points = [70, 30, 10, 20, 19, 29];
  const plan = a.planEdit([head, body], head);
  assert.equal(plan.edits.length, 1);
  assert.deepEqual([...plan.edits[0].next], [0, 20, 10, 28, 19, 29]);
});

test('canvas.drawn trims a single protruding pixel whether the head or person is drawn last', async () => {
  for (const drawHead of [true, false]) {
    const a = load();
    // The 3x3 head protrudes by one pixel at the upper left of a 3x4 person.
    const head = mask('head', 1, 0, { points: [0, 9, 10, 20, 12, 22] });
    const person = mask('person', 1, 0, { points: [1, 11, 10, 20, 12, 23] });
    const fresh = drawHead ? head : person;
    fresh.serverID = undefined;
    a.set(drawHead ? person : head);
    a.drawn(fresh.points);
    a.set(head, person);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...head.points], [1, 8, 10, 20, 12, 22]);
    assert.equal(head.saved, 1);
    assert.equal(person.saved, 0);
    assert.equal(a.prompts.length, 0);
    await a.runMaskAction('undo');
    assert.deepEqual([...head.points], [0, 9, 10, 20, 12, 22]);
  }
});

test('editing a person fits the matching head only, never another person’s head or a locked one', async () => {
  const a = load({ mode: 'off' });
  const person = mask('person', 100);
  const head = mask('head', 20);
  const locked = mask('head', 20, 95, { lock: true });
  const otherPerson = mask('person', 60, 70);
  const otherHead = mask('head', 25, 90);
  a.set(person, head, otherPerson, otherHead, locked);
  const stroke = mask('person', 99, 1).points;
  a.edited(person, stroke);
  person.points = [...stroke];
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...head.points], [0, 19, 1, 0, 19, 0]);
  assert.equal(otherHead.saved + locked.saved + otherPerson.saved + person.saved, 0);
});

test('native draws require the newly created mask to match the exact stroke', async () => {
  const a = load();
  const peer = mask('wall', 10);
  const road = mask('road', 15, 0, { serverID: undefined });
  a.set(peer);
  a.drawn(mask('road', 14).points);
  a.set(peer, road);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(road.saved + peer.saved, 0);
  assert.match(a.messages.join(' '), /CVAT/);
});

test('Preserve combines a head fit and same-label overlap in one save, Overwrite uses only fitted pixels', async () => {
  for (const mode of ['clip_new', 'cut_others']) {
    const a = load({ mode });
    const head = mask('head', 100, 0, { serverID: undefined });
    const person = mask('person', 90);
    const peer = mask('head', 11, 89);
    a.set(person, peer);
    a.drawn(head.points);
    a.set(person, peer, head);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(head.saved, 1);
    assert.equal(head.points[1], mode === 'clip_new' ? 89 : 90);
    assert.equal(peer.points[1], mode === 'clip_new' ? 11 : 10);
    assert.equal(person.saved + a.prompts.length, 0);
    await a.runMaskAction('undo');
    assert.equal(head.points[1], 100);
    assert.equal(peer.points[1], 11);
  }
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
    const peer = mask('head', 95, 110);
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

test('existing head finishes explain missing, tied and complete matches', async () => {
  for (const people of [[], [mask('person', 90), mask('person', 90, 10)], [mask('person', 100)]]) {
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
