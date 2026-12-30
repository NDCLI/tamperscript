const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Element {
  constructor(editing = false) { this.editing = editing; }
  closest() { return this.editing ? this : null; }
}
class HTMLElement extends Element {}
function load(source, origin, hasRoot = true, storage = {}) {
  const listeners = new Map();
  const prompts = [];
  const classes = new Set();
  const styles = [];
  const root = {
    classList: {
      toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
    appendChild(style) { styles.push(style.textContent); },
  };
  function register(surface) {
    return (name, callback) => {
      const key = `${surface}:${name}`;
      listeners.set(key, [...(listeners.get(key) || []), callback]);
    };
  }
  const document = {
    documentElement: hasRoot ? root : null,
    addEventListener: register('document'),
    createElement: () => ({}),
    getElementById: () => null, querySelector: () => null,
    querySelectorAll: () => [],
  };
  vm.runInNewContext(source, {
    location: { origin, pathname: '/tasks/1/jobs/2' }, document,
    localStorage: { getItem: key => JSON.stringify(storage[key] ?? null) },
    MutationObserver: class {observe(){}}, XMLHttpRequest: class {},
    window: { fetch() {}, addEventListener: register('window'), confirm(text) { prompts.push(text); return false; } },
    Element, HTMLElement,
  });
  function fire(name, values = {}) {
    const event = {
      type: name.split(':')[1], key: '', code: '', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
      target: new HTMLElement(), prevented: false,
      preventDefault() { this.prevented = true; },
      stopImmediatePropagation() { throw Error('Annotation event propagation was blocked'); },
      ...values,
    };
    for (const callback of listeners.get(name) || []) callback(event);
    return event;
  }
  return { listeners, styles, root, document, fire, prompts };
}

const fixed = fs.readFileSync(require('node:path').join(__dirname, 'cvat-shortcuts.user.js'), 'utf8');
function matches(source, address) {
  const url = new URL(address);
  return [...source.matchAll(/^\/\/\s*@match\s+(\S+)/gm)].some(([, pattern]) =>
    pattern.endsWith('/*') && url.origin === pattern.slice(0, -2));
}
const cloud = 'https://app.cvat.ai/tasks/1/jobs/2';
for (const address of [cloud, 'https://app.cvat.ai/', 'http://10.43.2.147:8080/tasks/1/jobs/2', 'http://10.43.2.12:8080/']) {
  assert.equal(matches(fixed, address), true, address);
  const app = load(fixed, new URL(address).origin);
  for (const listener of ['window:dblclick', 'window:wheel', 'document:input', 'window:keydown', 'window:keypress', 'window:keyup', 'window:contextmenu', 'window:selectstart']) {
    assert.ok(app.listeners.has(listener), listener);
  }
  assert.equal(app.styles.length, 1);
}
for (const address of ['https://example.com/', 'https://app.cvat.ai.example.com/', 'http://10.43.2.12:8081/']) {
  assert.equal(matches(fixed, address), false, address);
  vm.runInNewContext(fixed, { location: { origin: new URL(address).origin } });
}
const app = load(fixed, 'https://app.cvat.ai');
assert.equal(app.fire('window:selectstart').prevented, true);
assert.equal(app.fire('window:selectstart', { target: new HTMLElement(true) }).prevented, false);
assert.equal(app.fire('window:selectstart', { target: { parentElement: new HTMLElement(true) } }).prevented, false);
assert.equal(app.fire('window:contextmenu').prevented, true);
assert.equal(app.fire('window:contextmenu', { altKey: true }).prevented, false);
assert.equal(app.fire('window:contextmenu', { target: new HTMLElement(true) }).prevented, false);
assert.equal(app.fire('window:keydown', { ctrlKey: true, key: 'a', code: 'KeyA' }).prevented, true);
assert.equal(app.fire('window:keydown', { metaKey: true, key: 'a', code: 'KeyA' }).prevented, true);
assert.equal(app.fire('window:keydown', { ctrlKey: true, key: 'a', code: 'KeyA', target: new HTMLElement(true) }).prevented, false);
app.fire('window:keydown', { key: 'Alt', altKey: true });
assert.equal(app.fire('window:selectstart').prevented, false);
app.fire('window:keyup', { key: 'Alt' });
assert.equal(app.fire('window:selectstart').prevented, true);
app.fire('window:keydown', { key: 'Alt', altKey: true });
app.fire('window:blur');
assert.equal(app.fire('window:selectstart').prevented, true);
const mask = new Element();
mask.namespaceURI = 'http://www.w3.org/2000/svg';
mask.closest = () => mask;
const doubleClick = app.fire('window:dblclick', { button: 0, target: mask });
assert.equal(doubleClick.shiftKey, true, 'Double click still activates Edit mask');
assert.equal(doubleClick.prevented, false);
const early = load(fixed, 'https://app.cvat.ai', false);
assert.equal(early.styles.length, 0);
early.document.documentElement = early.root;
early.fire('document:DOMContentLoaded');
assert.equal(early.styles.length, 1, 'Style installs when document root becomes available');

// Frame shortcuts work without a brush toolbox. Cancel the preview so no data is saved.
function checkHeadShortcut(settings, key) {
  const job = load(fixed, 'https://app.cvat.ai', true, { 'cvat-shortcuts-mask-settings-v1': settings });
  const mask = (clientID, name, size) => ({ shapeType: 'mask', clientID, frame: 1,
    label: { name }, points: [0, size, 0, 0, size - 1, 0] });
  const states = [mask(1, 'head', 100), mask(2, 'person', 90)];
  const annotation = { annotations: { states }, job: { instance: { id: 2 } }, player: { frame: { number: 1 } } };
  const store = { getState: () => ({ annotation }), dispatch() {} };
  job.root.__reactContainer$mock = { memoizedProps: { store } };
  job.document.querySelector = selector => selector === '#root' || selector.includes('#cvat_canvas_wrapper') ? job.root : null;
  const press = (letter, opts = {}) => job.fire('window:keydown', {
    altKey: true, key: letter.toLowerCase(), code: 'Key' + letter, stopImmediatePropagation() {}, ...opts,
  });
  assert.equal(press('H', { target: new HTMLElement(true) }).prevented, false);
  assert.equal(press('H', { isComposing: true }).prevented, false);
  press('H', { repeat: true });
  if (key !== 'H') assert.equal(press('H').prevented, false);
  assert.equal(job.prompts.length, 0);
  if (key) {
    assert.equal(press(key).prevented, true);
    assert.equal(job.prompts.length, 1);
    assert.match(job.prompts[0], /head #1 .*10\/100 px/);
  }
}
checkHeadShortcut({}, 'H');
checkHeadShortcut({ 'fit-heads': 'Alt+J' }, 'J');
checkHeadShortcut({ 'fit-heads': '' }, null);
checkHeadShortcut({ brush: 'Alt+H' }, null);
console.log('PASS: head alignment shortcut, saved bindings, cancellation, repeat, editable and composition guards.');

// The preview is scoped to the legacy internal mask layer. Re-render only
// new objects until a stroke is replaced, the canvas changes or CVAT clears it.
function brushFixture(origin, { enabled = true, modern = false, rim = true, legacyRim } = {}) {
  const app = load(fixed, origin, true, {
    'cvat-tools-antispill-settings-v1': { rulesVersion: 3, fastBrush: enabled,
      ...(legacyRim === undefined ? { includeEraserRim: rim } : { includeBrushRim: legacyRim }) },
  });
  const target = new HTMLElement();
  target.closest = selector => selector === '.cvat_masks_canvas_wrapper' ? target : null;
  const calls = { native: 0, strokes: 0, cursor: 0 };
  const events = new Map();
  const context = () => ({ canvas: { width: 128, height: 64 }, save() {}, restore() {}, transform() {} });
  const marker = { left: 1, top: 2, render(ctx) { assert.equal(ctx, canvas.contextTop); calls.cursor++; } };
  const native = () => { calls.native++; };
  const canvas = { contextTop: context(), contextContainer: context(), upperCanvasEl: target,
    viewportTransform: [1, 0, 0, 1, 0, 0], selection: false, clearContext() {}, renderAll: native,
    on: (name, cb) => events.set(name, cb), off: name => events.delete(name),
    size: () => handler.drawnObjects.length + Number(!!handler.brushMarker) };
  const stamp = () => ({ render(ctx) { assert.equal(ctx, canvas.contextContainer); calls.strokes++; } });
  const handler = { canvas, drawnObjects: [stamp()], brushMarker: marker, isDrawing: true, tool: { type: 'brush' } };
  if (modern) handler.renderDrawnObject = () => {};
  const store = { dispatch() {}, getState: () => ({ annotation: { annotations: { states: [] },
    canvas: { instance: { view: { masksHandler: handler } } } } }) };
  app.root.__reactContainer$mock = { memoizedProps: { store } };
  app.document.querySelector = selector => selector === '#root' ? app.root : null;
  app.fire('document:pointerover', { target });
  app.fire('document:pointerdown', { target });
  return { handler, canvas, native, calls, events, stamp, document: app.document };
}
for (const origin of ['http://10.43.2.147:8080', 'http://10.43.2.12:8080']) {
  for (const opts of [{ enabled: false }, { modern: true }]) {
    const a = brushFixture(origin, opts);
    assert.equal(a.canvas.renderAll, a.native);
  }
  const { canvas, handler, calls, stamp, events } = brushFixture(origin);
  canvas.renderAll();
  for (let i = 0; i < 100; i++) {
    handler.brushMarker.left++;
    canvas.renderAll();
    handler.drawnObjects.push(stamp());
    canvas.renderAll();
  }
  assert.deepEqual(calls, { strokes: 101, cursor: 101, native: 0 });
  events.get('before:render')({ ctx: {} });
  canvas.renderAll();
  assert.equal(calls.strokes, 101, 'a separate export canvas does not reset the preview');
  handler.drawnObjects = [stamp(), stamp()];
  canvas.renderAll();
  assert.equal(calls.strokes, 103);
  canvas.contextContainer.canvas.width++;
  canvas.renderAll();
  assert.equal(calls.strokes, 105);
  events.get('canvas:cleared')();
  canvas.renderAll();
  assert.equal(calls.strokes, 107);
  handler.isPolygonDrawing = true;
  canvas.renderAll();
  assert.equal(calls.native, 1);
}
for (const origin of [cloud, 'https://author-enclosed-backing-indication.trycloudflare.com']) {
  const a = brushFixture(new URL(origin).origin);
  assert.equal(a.canvas.renderAll, a.native);
  assert.equal(a.events.has('object:added'), false);
}
// A barely visible edge still needs a fully opaque eraser. Feed a synthetic
// cursor image with blank, faint and solid pixels into the actual renderer.
for (const enabled of [true, false]) {
  const origin = 'http://10.43.2.147:8080';
  assert.equal(brushFixture(origin, { enabled, rim: false }).events.has('object:added'), false);
  assert.equal(brushFixture(origin, { enabled, legacyRim: false }).events.has('object:added'), false);
  assert.equal(brushFixture(origin, { enabled, legacyRim: true }).events.has('object:added'), true);
  const { handler, events, document } = brushFixture(origin, { enabled });
  document.createElement = () => {
    const surface = {};
    const context = {
      beginPath() {}, arc() {}, rect() {}, fill() {}, stroke() {}, fillRect() {},
      getImageData: () => ({ data: Uint8ClampedArray.of(0,0,0,0, 255,255,255,1, 0,0,0,255) }),
      putImageData(image) { surface.alpha = [...image.data].filter((_, i) => i % 4 === 3); },
    };
    surface.getContext = () => context;
    return surface;
  };
  const add = target => events.get('object:added')({ target });
  const draws = [];
  const ctx = { save() {}, restore() {}, drawImage(bitmap, x, y) { draws.push({ bitmap, x, y }); } };
  for (const [type, size] of [['circle', 2], ['rect', 10], ['circle', 100]]) {
    const shape = { type, width: size, left: 9.7, top: 11.3, visible: true, opacity: 0.75 };
    handler.tool.type = 'eraser';
    handler.brushMarker = { ...shape, globalCompositeOperation: 'source-over' };
    add(handler.brushMarker);
    handler.brushMarker.render(ctx);
    const cursor = draws.pop();
    assert.equal(cursor.bitmap.width, size + 1);
    const erase = { ...shape, globalCompositeOperation: 'destination-out' };
    add(erase);
    const nativeRender = () => {};
    const brush = { ...shape, globalCompositeOperation: 'xor', render: nativeRender };
    add(brush);
    assert.equal(brush.render, nativeRender, 'never change a paint stamp, even before tool state catches up');
    handler.tool.type = 'brush';
    handler.brushMarker = { ...shape, globalCompositeOperation: 'source-over', render: nativeRender };
    for (const object of [handler.brushMarker, brush, { ...brush, type: 'line', strokeWidth: size }]) {
      add(object);
      assert.equal(object.render, nativeRender);
    }
    // A later render/export while using Brush must still replay the earlier eraser.
    erase.render(ctx);
    const ink = draws.pop();
    assert.deepEqual([ink.x, ink.y, ink.bitmap.width], [cursor.x, cursor.y, cursor.bitmap.width]);
    assert.deepEqual(ink.bitmap.alpha, [0, 255, 255]);
    assert.equal(ctx.globalCompositeOperation, 'destination-out');
  }
  handler.tool.type = 'eraser';
  events.get('mouse:down:before')();
  const line = { type: 'line', strokeWidth: 1, x1: 0, x2: 7, y1: 1, y2: 1, visible: true, globalCompositeOperation: 'destination-out' };
  add(line);
  line.render(ctx);
  assert.equal(draws.length, 0, 'never connect a hover to an independent click');
  const polygon = { type: 'polygon', globalCompositeOperation: 'xor' };
  add(polygon);
  assert.equal(polygon.render, undefined);
}
console.log('PASS: native brush and solid eraser rim after tool changes, with acceleration on or off.');
console.log('PASS: brush preview host scope, opt-out, native fallback, cursor, append, resize and reset.');
console.log('PASS: host matching; blocked selection/context menu/Ctrl+A; editable and Alt exceptions; Alt release/blur; Edit mask double click; early DOM startup. Simulated events only.');
