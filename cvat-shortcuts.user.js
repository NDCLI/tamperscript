// ==UserScript==
// @name         CVAT - khóa zoom, Switch label nhanh, Edit mask và Tách biên
// @namespace    cvat-internal-shortcuts
// @version      2.3.14
// @description  Khóa zoom, đổi nhãn, Edit mask, chỉnh brush, Tab khóa đối tượng; Preserve / Overwrite / Free Draw (Whitelist + nút trên thanh ngang); chặn chọn chữ/menu ngoài ô nhập, giữ Alt để copy; Cắt head theo person
// @match        http://10.43.2.147:8080/*
// @match        http://10.43.2.12:8080/*
// @match        https://app.cvat.ai/*
// @match        https://author-enclosed-backing-indication.trycloudflare.com/*
// @run-at       document-start
// @grant        none
// @updateURL    https://raw.githubusercontent.com/NDCLI/tamperscript/main/cvat-shortcuts.user.js
// @downloadURL  https://raw.githubusercontent.com/NDCLI/tamperscript/main/cvat-shortcuts.user.js
// ==/UserScript==

(() => {
  'use strict';

  const internalCVAT = [
    'http://10.43.2.147:8080',
    'http://10.43.2.12:8080',
  ].includes(location.origin);
  if (!internalCVAT && ![
    'https://app.cvat.ai',
    'https://author-enclosed-backing-indication.trycloudflare.com',
  ].includes(location.origin)) return;

  const wait = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  let switchingLicenseplate = false;

  function isEditing(target) {
    return target instanceof HTMLElement && (
      target.isContentEditable ||
      Boolean(target.closest('input, textarea, select, [role="textbox"]'))
    );
  }

  // =========================================================================
  // MODULE CHỐNG TRÀN / GHI ĐÈ MASK (Chỉ sửa mask trực tiếp trong CVAT, không chặn lưu)
  // =========================================================================
  const ANTISPILL_STORAGE_KEY = 'cvat-tools-antispill-settings-v1';
  const ANTISPILL_MAX_MASK_PIXELS = 40_000_000;
  const ANTISPILL_MODE_ORDER = ['clip_new', 'cut_others', 'off'];
  const HEAD_HINT = 'Nếu đầu chỉ chạm người bên cạnh, giữ nguyên và xét lại khi vẽ người. Có thể ghép đầu và người bằng Group trong CVAT.';
  const ANTISPILL_MODE_META = {
    clip_new: {
      icon: '🛡', label: 'Preserve', color: '#08785a',
      hint: 'Cắt phần chồng lấn trên mask vừa vẽ hoặc sửa. Giữ nguyên các mask cũ.',
    },
    cut_others: {
      icon: '✂', label: 'Overwrite', color: '#a64b00',
      hint: 'Giữ mask vừa vẽ hoặc sửa và cắt phần giao trên các mask cũ.',
    },
    off: {
      icon: '⏻', label: 'Free Draw', color: '#596579',
      hint: 'Cho phép các mask chồng lấn mà không tự động tách biên.',
    },
  };
  const EXTRA_PAIRS = [
    'bus|person', 'person|truck', 'person|van',
    'bicycle|head', 'head|motorbike',
    'bus|licenseplate', 'licenseplate|truck', 'licenseplate|van',
  ];
  const DEFAULT_ALLOWED_OVERLAP_PAIRS = [
    'head|person',
    'bus|head',
    'car|head',
    'head|truck',
    'head|van',
    'head|vehicle',
    'licenseplate|vehicle',
    'car|licenseplate',
    'car|person',
    'person|vehicle',
    'bicycle|person',
    'motorbike|person',
    ...EXTRA_PAIRS,
  ];
  const DEFAULT_ANTISPILL_SETTINGS = {
    rulesVersion: 3,
    fastBrush: true,
    includeEraserRim: true,
    fitHead: true,
    mode: 'clip_new', // 'clip_new' | 'cut_others' | 'off'
    allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS],
    applySameLabel: true,
    maxCutPercent: 40,
  };

  function normalizeLabelPair(a, b) {
    return [String(a || '').trim().toLowerCase(), String(b || '').trim().toLowerCase()].sort().join('|');
  }

  function loadAntispillSettings() {
    try {
      const raw = JSON.parse(localStorage.getItem(ANTISPILL_STORAGE_KEY));
      if (!raw || typeof raw !== 'object') {
        return { ...DEFAULT_ANTISPILL_SETTINGS, allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS] };
      }
      // Enable automatic tools once on upgrade. Later opt-outs must survive a reload.
      const upgrade = (raw.rulesVersion ?? 0) < DEFAULT_ANTISPILL_SETTINGS.rulesVersion;
      const settings = {
        rulesVersion: DEFAULT_ANTISPILL_SETTINGS.rulesVersion,
        fastBrush: raw.fastBrush !== false,
        includeEraserRim: (raw.includeEraserRim ?? raw.includeBrushRim) !== false,
        fitHead: upgrade || raw.fitHead !== false,
        mode: ANTISPILL_MODE_ORDER.includes(raw.mode) && !(upgrade && raw.mode === 'off')
          ? raw.mode : DEFAULT_ANTISPILL_SETTINGS.mode,
        allowedPairs: Array.isArray(raw.allowedPairs)
          ? [...new Set([
              'head|person',
              ...(raw.rulesVersion >= 2 ? [] : EXTRA_PAIRS),
              ...raw.allowedPairs.filter((s) => typeof s === 'string' && s.includes('|')).map((s) => {
                const [x, y] = s.split('|');
                return normalizeLabelPair(x, y);
              }),
            ])]
          : [...DEFAULT_ALLOWED_OVERLAP_PAIRS],
        applySameLabel: upgrade || raw.applySameLabel !== false,
        maxCutPercent: typeof raw.maxCutPercent === 'number' && Number.isFinite(raw.maxCutPercent)
          ? Math.max(5, Math.min(100, Math.round(raw.maxCutPercent)))
          : DEFAULT_ANTISPILL_SETTINGS.maxCutPercent,
      };
      if (upgrade) {
        try { localStorage.setItem(ANTISPILL_STORAGE_KEY, JSON.stringify(settings)); } catch { /* optional */ }
      }
      return settings;
    } catch {
      return { ...DEFAULT_ANTISPILL_SETTINGS, allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS] };
    }
  }

  let antispillSettings = loadAntispillSettings();
  let lastCutUndo = null;
  let antispillPopoverEl = null;
  let cachedReduxStore = null;
  let realtimeTrimRunning = false;

  // ── Access CVAT 2.x Redux Store + Live ObjectStates for ZERO-F5 Realtime Editing ──
  function isValidCvatStore(candidate) {
    return Boolean(
      candidate &&
      typeof candidate.getState === 'function' &&
      typeof candidate.dispatch === 'function' &&
      candidate.getState()?.annotation?.annotations?.states !== undefined,
    );
  }

  function findCvatReduxStore() {
    if (isValidCvatStore(cachedReduxStore)) return cachedReduxStore;

    const roots = [
      document.querySelector('#root'),
      document.querySelector('.cvat-annotation-page'),
      document.querySelector('#cvat_canvas_wrapper'),
      document.body?.firstElementChild,
    ].filter(Boolean);

    const visited = new Set();
    const queue = [];

    for (const el of roots) {
      const keys = Object.keys(el);
      for (const k of keys) {
        if (k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
          const fiber = el[k];
          if (fiber && !visited.has(fiber)) {
            visited.add(fiber);
            queue.push(fiber);
          }
        }
      }
      const legacyRoot = el._reactRootContainer?._internalRoot?.current;
      if (legacyRoot && !visited.has(legacyRoot)) {
        visited.add(legacyRoot);
        queue.push(legacyRoot);
      }
    }

    // Walk both up (.return) and down (.child/.sibling) safely with a cap
    let steps = 0;
    while (queue.length > 0 && steps < 1200) {
      const node = queue.shift();
      steps += 1;
      const candidates = [
        node.memoizedProps?.store,
        node.memoizedProps?.value?.store,
        node.stateNode?.store,
        node.pendingProps?.store,
        node.pendingProps?.value?.store,
      ];
      for (const c of candidates) {
        if (isValidCvatStore(c)) {
          cachedReduxStore = c;
          return c;
        }
      }
      for (const next of [node.return, node.child, node.sibling]) {
        if (next && !visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return null;
  }

  // CVAT 2.57 redraws every Fabric object both when the marker moves and
  // when a stamp is added. Reuse the lower canvas for the committed prefix.
  // Keep Fabric's object list, input events and toCanvasElement export pipeline.
  let brushPreview = null;
  function disableBrushPreview() {
    const preview = brushPreview;
    brushPreview = null;
    if (preview) preview.detach();
  }

  // Fabric 5.3 normally retains at least 256 x 256 pixels for every tiny dot.
  // Keep its native scale and centering, with an even-sized transparent border.
  // Only these individual CVAT brush stamps get smaller backing canvases.
  function stampCacheSize(dims) {
    const { width, height } = dims;
    const size = Object.getPrototypeOf(this)._limitCacheSize.call(this, dims);
    const cache = this._cacheCanvas;
    if (cache && size.width === 256 && size.height === 256 && !size.capped &&
        width > 0 && height > 0 && width <= 224 && height <= 224) {
      size.width = Math.ceil((width + 8) / 2) * 2;
      size.height = Math.ceil((height + 8) / 2) * 2;
      // A fresh browser canvas starts at 300 x 150. Fabric normally only grows it.
      if (cache.width !== size.width) cache.width = size.width;
      if (cache.height !== size.height) cache.height = size.height;
    }
    return size;
  }

  // CVAT 2.57 saves every nonzero alpha as foreground. A partially transparent
  // eraser edge therefore looks erased, but survives the conversion to RLE.
  // Rasterize the cursor once in image pixels, including its white outline.
  const eraserTips = new Map();
  function eraserTip(round, diameter) {
    const key = round ? diameter : -diameter;
    if (eraserTips.has(key)) return eraserTips.get(key);
    const marker = document.createElement('canvas');
    marker.width = marker.height = diameter;
    const ctx = marker.getContext('2d');
    const r = diameter / 2;
    ctx.fillStyle = '#000';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (round) ctx.arc(r, r, r - 0.5, 0, 2 * Math.PI);
    else ctx.rect(0.5, 0.5, diameter - 1, diameter - 1);
    ctx.fill();
    ctx.stroke();

    // Read only the small, detached cursor bitmap, never the frame or mask.
    const image = ctx.getImageData(0, 0, diameter, diameter);
    const data = image.data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i]) data[i] = Math.max(80, data[i]);
    }
    ctx.putImageData(image, 0, 0);
    const eraser = document.createElement('canvas');
    eraser.width = eraser.height = diameter;
    for (let i = 3; i < data.length; i += 4) if (data[i]) data[i] = 255;
    eraser.getContext('2d').putImageData(image, 0, 0);
    const tip = { marker, eraser };
    if (eraserTips.size >= 8) eraserTips.delete(eraserTips.keys().next().value);
    eraserTips.set(key, tip);
    return tip;
  }

  // Fabric calls this same per-object renderer for the preview and the native
  // export. No frame processing, store update or mask replacement is involved.
  function renderEraserPixels(ctx) {
    if (!this.visible) return;
    const line = this.type === 'line';
    const round = line ? this.strokeLineCap === 'round' : this.type === 'circle';
    const width = line ? (round ? 2 * Math.round(this.strokeWidth / 2) : this.strokeWidth) : this.width;
    const cursor = this.globalCompositeOperation !== 'destination-out';
    const tip = eraserTip(round, Math.round(width) + 1);
    ctx.save();
    try {
      ctx.imageSmoothingEnabled = false;
      ctx.globalAlpha = cursor ? this.opacity : 1;
      ctx.globalCompositeOperation = this.globalCompositeOperation;
      if (!line) {
        ctx.drawImage(cursor ? tip.marker : tip.eraser, Math.round(this.left), Math.round(this.top));
      } else {
        // CVAT stores the two top-left stamp positions on each connecting line.
        // Both endpoints already have a dot. Fill any skipped pixels between them.
        const x = Math.round(this.x1), y = Math.round(this.y1);
        const dx = Math.round(this.x2) - x, dy = Math.round(this.y2) - y;
        const steps = Math.max(Math.abs(dx), Math.abs(dy));
        for (let i = 1; i < steps; i++) {
          ctx.drawImage(tip.eraser, x + Math.round(dx * i / steps), y + Math.round(dy * i / steps));
        }
      }
    } finally { ctx.restore(); }
  }

  function installBrushPreview(handler) {
    const canvas = handler?.canvas;
    if (!internalCVAT || (!antispillSettings.fastBrush && !antispillSettings.includeEraserRim) ||
        !canvas || brushPreview?.canvas === canvas ||
        typeof handler.renderDrawnObject === 'function' || !Array.isArray(handler.drawnObjects) ||
        !canvas.contextContainer || !canvas.contextTop || !Array.isArray(canvas.viewportTransform) ||
        canvas.selection !== false || !['renderAll', 'clearContext', 'size', 'on', 'off'].every(k => typeof canvas[k] === 'function')) return;
    disableBrushPreview();
    const nativeRender = canvas.renderAll;
    let prefix = null;
    let cursor = null;
    let strokeDots = 0;

    function startStroke() {
      strokeDots = 0;
    }

    function prepareEraser({ target }) {
      if (!antispillSettings.includeEraserRim || !target || handler.isInsertion || handler.isPolygonDrawing ||
          !['circle', 'rect', 'line'].includes(target.type) || target.evented || target.selectable) return;
      const marker = target === handler.brushMarker;
      // Leave the brush marker, stamps and connectors on CVAT's native renderer.
      // An existing eraser stroke keeps its own renderer after switching tools.
      if (handler.tool?.type !== 'eraser') {
        if (marker && target.render === renderEraserPixels) delete target.render;
        return;
      }
      if (!marker && target.globalCompositeOperation !== 'destination-out') return;
      const size = target.type === 'line' ? target.strokeWidth : target.width;
      if (!Number.isFinite(size) || size <= 0 || size > 4096) return;
      // The first mouse-down can generate a line from the last hover point.
      // Only connect two actual dots from this stroke.
      if (!marker && target.type !== 'line') strokeDots++;
      if (target.type === 'line' && strokeDots < 2) {
        target.render = () => {};
        return;
      }
      target.render = renderEraserPixels;
    }
    function reset() {
      prefix = null;
      if (cursor && canvas.contextTop) canvas.clearContext(canvas.contextTop);
      cursor = null;
    }
    function invalidate(event) {
      // CVAT also renders to a separate export canvas to check for empty masks.
      if (event?.ctx === canvas.contextContainer) reset();
    }
    function paint(ctx, objects, from) {
      ctx.save();
      try {
        ctx.imageSmoothingEnabled = canvas.imageSmoothingEnabled;
        ctx.transform(...canvas.viewportTransform);
        for (let i = from; i < objects.length; i++) {
          const object = objects[i];
          // Leave connecting lines at native size: diagonal strokes can round differently.
          if (object.render !== renderEraserPixels && ctx === canvas.contextContainer &&
              object.objectCaching && !object.shadow && !object.clipPath &&
              !object.stroke && (object.type === 'circle' || object.type === 'rect') &&
              !Object.hasOwn(object, '_limitCacheSize') && typeof object._limitCacheSize === 'function') {
            object._limitCacheSize = stampCacheSize;
          }
          object.render(ctx);
        }
      } finally { ctx.restore(); }
    }
    function renderPreview() {
      const list = handler.drawnObjects;
      const marker = handler.brushMarker;
      const lower = canvas.contextContainer;
      const upper = canvas.contextTop;
      if ((!handler.isDrawing && !handler.isEditing) || handler.isInsertion || handler.isPolygonDrawing ||
          !['brush', 'eraser'].includes(handler.tool?.type) || (!marker && !handler.isMouseDown) ||
          !lower || !upper || !Array.isArray(list) ||
          canvas.size() !== list.length + Number(!!marker) || canvas.getActiveObject?.()) {
        reset();
        return nativeRender.call(canvas);
      }
      try {
        canvas.cancelRequestedRender?.();
        const transform = canvas.viewportTransform;
        if (!prefix || prefix.list !== list || prefix.count > list.length ||
            (prefix.count && prefix.last !== list[prefix.count - 1]) ||
            prefix.width !== lower.canvas.width || prefix.height !== lower.canvas.height ||
            !prefix.transform.every((v, i) => v === transform[i])) {
          reset();
          canvas.clearContext(lower);
          canvas.calcViewportBoundaries?.();
          prefix = { list, count: 0, width: lower.canvas.width, height: lower.canvas.height, transform: [...transform] };
        }
        if (list.length > prefix.count) {
          paint(lower, list, prefix.count);
          prefix.count = list.length;
          prefix.last = list[list.length - 1];
        }
        if (marker && (!cursor || cursor.marker !== marker || cursor.x !== marker.left || cursor.y !== marker.top)) {
          canvas.clearContext(upper);
          paint(upper, [marker], 0);
          cursor = { marker, x: marker.left, y: marker.top };
        } else if (!marker && cursor) {
          canvas.clearContext(upper);
          cursor = null;
        }
        return canvas;
      } catch (error) {
        // A different Fabric implementation must not interrupt a gesture.
        detach();
        console.warn('[CVAT] Đã trở về cách vẽ gốc.', error);
        return nativeRender.call(canvas);
      }
    }
    function detach() {
      if (canvas.renderAll === renderPreview) canvas.renderAll = nativeRender;
      canvas.off('mouse:down:before', startStroke);
      canvas.off('object:added', prepareEraser);
      if (handler.brushMarker?.render === renderEraserPixels) delete handler.brushMarker.render;
      // Keep already drawn strokes unchanged when preferences change mid-edit.
      canvas.off('before:render', invalidate);
      canvas.off('canvas:cleared', reset);
      for (const object of handler.drawnObjects || []) {
        if (object._limitCacheSize === stampCacheSize) delete object._limitCacheSize;
      }
      reset();
    }
    if (antispillSettings.includeEraserRim) {
      canvas.on('mouse:down:before', startStroke);
      canvas.on('object:added', prepareEraser);
      prepareEraser({ target: handler.brushMarker });
    }
    if (antispillSettings.fastBrush) {
      canvas.on('before:render', invalidate);
      canvas.on('canvas:cleared', reset);
      canvas.renderAll = renderPreview;
    }
    brushPreview = { canvas, detach() {
      detach();
      if (canvas.lowerCanvasEl?.isConnected) nativeRender.call(canvas);
    } };
  }

  if (internalCVAT) {
    const prepareBrush = event => {
      if ((!antispillSettings.fastBrush && !antispillSettings.includeEraserRim) || !(event.target instanceof Element) ||
          !event.target.closest('.cvat_masks_canvas_wrapper') ||
          event.target === brushPreview?.canvas.upperCanvasEl) return;
      const instance = findCvatReduxStore()?.getState()?.annotation?.canvas?.instance;
      const handler = instance?.view?.masksHandler;
      if (handler?.canvas?.upperCanvasEl === event.target) installBrushPreview(handler);
    };
    document.addEventListener('pointerover', prepareBrush, true);
    document.addEventListener('pointerdown', prepareBrush, true);
  }

  function decodeMaskFromPoints(pts) {
    if (!Array.isArray(pts) || pts.length < 5) return null;
    const left = Math.round(pts[pts.length - 4]);
    const top = Math.round(pts[pts.length - 3]);
    const right = Math.round(pts[pts.length - 2]);
    const bottom = Math.round(pts[pts.length - 1]);
    const width = right - left + 1;
    const height = bottom - top + 1;
    const total = width * height;
    if (![left, top, right, bottom].every(Number.isSafeInteger) || left < 0 || top < 0 || width <= 0 || height <= 0 || total > ANTISPILL_MAX_MASK_PIXELS) return null;
    const rle = pts.slice(0, -4);
    if (!rle.every(run => Number.isSafeInteger(run) && run >= 0) ||
        rle.reduce((sum, run) => sum + run, 0) !== total) return null;
    const data = new Uint8Array(total);
    let offset = 0;
    let fg = false;
    for (let i = 0; i < rle.length; i++) {
      const run = Math.max(0, Math.floor(rle[i]));
      const stop = Math.min(total, offset + run);
      if (fg && stop > offset) data.fill(1, offset, stop);
      offset = stop;
      fg = !fg;
      if (offset >= total) break;
    }
    return { left, top, right, bottom, width, height, data };
  }
  function countMaskPixels(mask) {
    let count = 0;
    const d = mask.data;
    for (let i = 0; i < d.length; i++) if (d[i]) count++;
    return count;
  }

  function countOverlapPixels(a, b) {
    const x1 = Math.max(a.left, b.left);
    const y1 = Math.max(a.top, b.top);
    const x2 = Math.min(a.right, b.right);
    const y2 = Math.min(a.bottom, b.bottom);
    if (x2 < x1 || y2 < y1) return 0;
    let overlap = 0;
    for (let y = y1; y <= y2; y++) {
      const aRow = (y - a.top) * a.width;
      const bRow = (y - b.top) * b.width;
      for (let x = x1; x <= x2; x++) {
        if (a.data[aRow + (x - a.left)] && b.data[bRow + (x - b.left)]) overlap++;
      }
    }
    return overlap;
  }

  function encodeGridToCvatPoints(data, gridWidth, gridHeight, offsetLeft, offsetTop) {
    let minX = gridWidth;
    let minY = gridHeight;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < gridHeight; y++) {
      const row = y * gridWidth;
      for (let x = 0; x < gridWidth; x++) {
        if (data[row + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return null;

    const tightW = maxX - minX + 1;
    const tightH = maxY - minY + 1;
    const rle = [];
    let cur = 0;
    let run = 0;
    for (let y = minY; y <= maxY; y++) {
      const row = y * gridWidth;
      for (let x = minX; x <= maxX; x++) {
        const val = data[row + x] ? 1 : 0;
        if (val === cur) {
          run += 1;
        } else {
          rle.push(run);
          cur = val;
          run = 1;
        }
      }
    }
    rle.push(run);
    const left = offsetLeft + minX;
    const top = offsetTop + minY;
    return [...rle, left, top, left + tightW - 1, top + tightH - 1];
  }

  const BACKGROUND_LABELS = new Set([
    'ground', 'road', 'sidewalk', 'sky', 'building', 'structure',
    'vegetation', 'terrain', 'wall', 'fence', 'background',
  ]);

  function getMaskKeepPriority(labelName) {
    const l = String(labelName || '').trim().toLowerCase();
    return BACKGROUND_LABELS.has(l) ? 1 : 0; // 0 = foreground (keep), 1 = background (cut)
  }
  function usableLabel(name) {
    return !!name?.trim() && !/^(unknown|label[\s_#-]*\d+|unlabeled)$/i.test(name.trim());
  }

  function isMaskOverlapAllowed(a, b) {
    if (!usableLabel(a) || !usableLabel(b)) return true;
    const pair = normalizeLabelPair(a, b);
    return pair === 'head|person' || antispillSettings.allowedPairs.includes(pair) ||
      (!antispillSettings.applySameLabel && a.trim().toLowerCase() === b.trim().toLowerCase());
  }

  function groupID(state) {
    return Number(state.group?.id ?? state.group ?? 0) || 0;
  }

  function visibleMask(state) {
    return state.shapeType === 'mask' && !state.hidden && !state.outside &&
      Number.isInteger(state.clientID) && usableLabel(state.label?.name);
  }

  function readMask(state, points = state.points) {
    if (!visibleMask(state)) return null;
    const grid = decodeMaskFromPoints(points);
    if (!grid) return null;
    return { state, grid, name: state.label.name.trim().toLowerCase(), points };
  }

  function forOverlap(a, b, visit) {
    const left = Math.max(a.left, b.left), right = Math.min(a.right, b.right);
    const top = Math.max(a.top, b.top), bottom = Math.min(a.bottom, b.bottom);
    for (let y = top; y <= bottom; y++) {
      let i = (y - a.top) * a.width + left - a.left;
      let j = (y - b.top) * b.width + left - b.left;
      for (let x = left; x <= right; x++, i++, j++) {
        if (a.data[i] && b.data[j]) visit(i, j);
      }
    }
  }

  function subtract(grid, cutter) {
    let changed = false;
    forOverlap(grid, cutter, i => { grid.data[i] = 0; changed = true; });
    return changed;
  }

  // A head fit and a subsequent head-to-head cut can each look reasonable in
  // isolation. Check their combined effect against the original brush stroke.
  function propose(plan, mask, next, cutByHead = false) {
    const originalSize = countMaskPixels(mask.grid);
    const kept = countMaskPixels(next);
    const removed = originalSize - kept;
    if (removed <= 0) return false;
    if (!kept) {
      plan.warnings.push('Giữ nguyên ' + mask.name + ' #' + mask.state.clientID + ' vì cắt hết sẽ làm mất mask.');
      return false;
    }
    if (cutByHead && kept <= removed) {
      plan.warnings.push('Giữ nguyên đầu #' + mask.state.clientID + ' vì hai mask đầu chồng lên nhau quá nhiều.');
      return false;
    }
    if (!plan.brush && (kept < 2 || removed * 100 > originalSize * antispillSettings.maxCutPercent)) {
      plan.warnings.push(mask.name + ' #' + mask.state.clientID + ' vượt giới hạn (' + removed + '/' + originalSize + ' px)');
      return false;
    }
    const points = encodeGridToCvatPoints(next.data, next.width, next.height, next.left, next.top);
    if (!points) return false;
    // CVAT 2.57 cropMask returns [0, 0, 0, 0] for a single occupied row or column.
    if (internalCVAT && (points.at(-4) === points.at(-2) || points.at(-3) === points.at(-1))) {
      plan.warnings.push('Giữ nguyên ' + mask.name + ' #' + mask.state.clientID + ' vì phần còn lại quá mỏng để CVAT lưu.');
      return false;
    }
    plan.edits.push({ ...snapshot(mask.state), next: points, removed, originalSize });
    return true;
  }

  // A person already covering most of another head is not a safe match for
  // an ungrouped head. Count locked heads too, even outside the new head's box.
  function hasOtherHead(head, person, heads) {
    const group = groupID(person.state);
    return heads.some(other => {
      if (other.name !== 'head' || other.state.clientID === head.state.clientID) return false;
      const otherGroup = groupID(other.state);
      if (otherGroup && otherGroup !== group) return false;
      const overlap = countOverlapPixels(other.grid, person.grid);
      return overlap > 0 && (otherGroup !== 0 || overlap * 2 > countMaskPixels(other.grid));
    });
  }

  // null defers the entire automatic head operation. A complete match returns
  // the original grid so ordinary overlap cleanup can still run.
  function fittedHead(plan, head, people, onlyPerson = null, getHeads = null) {
    const h = head.grid;
    const size = countMaskPixels(h);
    const group = groupID(head.state);
    let best = null, score = 0, second = 0;
    for (const person of people) {
      if (person.name !== 'person' || (group && groupID(person.state) !== group)) continue;
      const overlap = countOverlapPixels(h, person.grid);
      if (overlap > score) {
        second = score;
        score = overlap;
        best = person;
      } else second = Math.max(second, overlap);
    }
    if (onlyPerson && best !== onlyPerson) return null;
    if (!best) {
      if (plan.brush && !onlyPerson) {
        if (!size) plan.warnings.push('Khớp đầu · Mask đầu rỗng.');
        else if (group && !people.some(p => p.name === 'person' && groupID(p.state) === group)) {
          plan.warnings.push('Khớp đầu · Không thấy person chồng lên đầu trong nhóm #' + group + '.');
        } else plan.status = 'Khớp đầu · Giữ nguyên đầu. Sẽ xét lại khi bạn vẽ người.';
      }
      return null;
    }
    if (!plan.brush && score === size) return null;
    if (!plan.brush && score * 100 < size * 80) {
      plan.warnings.push('Giữ nguyên head #' + head.state.clientID + '. Căn chỉnh cả frame yêu cầu khớp ít nhất 80%.');
      return null;
    }
    if (second > 0 && (second * 10 >= score * 9 || (score - second) * 100 < size * 15)) {
      plan.warnings.push('Khớp đầu · Chưa xác định được người cho head #' + head.state.clientID + ' (' + score + ' và ' + second + ' px).');
      return null;
    }
    if (plan.brush && !group) {
      // Without an explicit CVAT group, the unmatched part is also a candidate:
      // the correct person may not have been drawn yet.
      if (score <= size - score || hasOtherHead(head, best, getHeads(best))) {
        const reason = score <= size - score ? 'chỉ khớp một phần' : 'đã có đầu khác';
        plan.status = 'Khớp đầu · Giữ nguyên đầu #' + head.state.clientID + '. Người #' +
          best.state.clientID + ' ' + reason + '. Sẽ xét lại khi bạn vẽ hoặc sửa người.';
        return null;
      }
    }
    if (score === size) {
      if (!onlyPerson) plan.status = 'Khớp đầu · Đầu đã nằm trọn trong mask người.';
      return h;
    }
    const next = { ...h, data: new Uint8Array(h.data.length) };
    forOverlap(h, best.grid, i => { next.data[i] = 1; });
    return next;
  }

  function nearbyMasks(states, active, include) {
    const result = [];
    const g = active.grid;
    for (const other of states) {
      if (other.clientID === active.state.clientID || !visibleMask(other) ||
          !include(other.label.name.trim().toLowerCase(), other)) continue;
      const points = other.points;
      if (!points || points.at(-4) > g.right || points.at(-3) > g.bottom ||
          points.at(-2) < g.left || points.at(-1) < g.top) continue;
      const peer = readMask(other, points);
      if (peer) result.push(peer);
    }
    return result;
  }

  function copyGrid(grid) {
    return { ...grid, data: grid.data.slice() };
  }

  function planEdit(states, state) {
    const plan = { brush: true, edits: [], warnings: [] };
    const active = readMask(state);
    const { mode, fitHead } = antispillSettings;
    if (!active || state.lock) return plan;
    const head = fitHead && active.name === 'head';
    const person = fitHead && active.name === 'person';
    if (!head && !person && mode === 'off') return plan;

    const peers = nearbyMasks(states, active, (name, other) =>
      (head && name === 'person') || (person && name === 'head') ||
      (mode !== 'off' && !(mode === 'cut_others' && other.lock) && !isMaskOverlapAllowed(active.name, name)));
    const conflicts = peers.filter(peer => !isMaskOverlapAllowed(active.name, peer.name));
    const fitted = head && fittedHead(plan, active, peers, null,
      body => nearbyMasks(states, body, (name, other) => name === 'head' && other.clientID !== state.clientID));
    // Do not let Preserve/Overwrite cut either head while the match is unresolved.
    if (head && !fitted) return plan;
    let result = fitted || active.grid;
    let cutByHead = false;
    // Test the entire remaining footprint, including overlap left over after an erasure.
    // Fit first so discarded head pixels can never cut into another mask.
    if (mode === 'clip_new' && conflicts.length) {
      const next = copyGrid(result);
      let changed = false;
      for (const peer of conflicts) {
        if (!subtract(next, peer.grid)) continue;
        changed = true;
        if (head && peer.name === 'head') cutByHead = true;
      }
      if (changed && next.data.includes(1)) result = next;
      else if (changed) {
        plan.warnings.push('Bỏ qua phần chồng lấn để tránh xóa hết ' + active.name + ' #' + state.clientID + '.');
        if (cutByHead) return plan;
      }
    }
    if (result !== active.grid && !propose(plan, active, result, cutByHead)) return plan;
    if (mode === 'cut_others') {
      for (const peer of conflicts) {
        const next = copyGrid(peer.grid);
        subtract(next, result);
        propose(plan, peer, next, head && peer.name === 'head');
      }
    }

    if (person) {
      const body = { ...active, grid: result };
      for (const child of peers) {
        if (child.name !== 'head' || child.state.lock || !countOverlapPixels(child.grid, result)) continue;
        const others = nearbyMasks(states, child, (name, other) =>
          name === 'person' && other.clientID !== state.clientID);
        const next = fittedHead(plan, child, [body, ...others], body, () => peers);
        if (next && next !== child.grid) propose(plan, child, next);
      }
    }
    return plan;
  }

  function planFrame(states, headsOnly) {
    const plan = { edits: [], warnings: [] };
    const masks = [];
    let pixels = 0;
    for (const state of states) {
      if (!visibleMask(state)) continue;
      if (headsOnly && !['head', 'person'].includes(state.label.name.trim().toLowerCase())) continue;
      const mask = readMask(state);
      if (!mask) {
        plan.warnings.push('Dữ liệu mask #' + state.clientID + ' không hợp lệ');
        continue;
      }
      pixels += mask.grid.data.length;
      if (pixels > 120_000_000) throw new Error('Frame quá lớn. Hãy chọn ít mask hơn.');
      masks.push(mask);
    }
    if (headsOnly) {
      const people = masks.filter(m => m.name === 'person');
      for (const m of masks) {
        if (m.name !== 'head' || m.state.lock) continue;
        const next = fittedHead(plan, m, people);
        if (next) propose(plan, m, next);
      }
      return plan;
    }
    masks.sort((a, b) => Number(!!b.state.lock) - Number(!!a.state.lock) ||
      getMaskKeepPriority(a.name) - getMaskKeepPriority(b.name) ||
      Number(a.state.serverID == null) - Number(b.state.serverID == null) ||
      a.state.clientID - b.state.clientID);
    // Higher-priority masks are finalized first. A rejected cut keeps the full original.
    for (let i = 0; i < masks.length; i++) {
      const target = masks[i];
      if (target.state.lock) continue;
      const next = { ...target.grid, data: target.grid.data.slice() };
      for (let j = 0; j < i; j++) {
        const other = masks[j];
        if (!isMaskOverlapAllowed(target.name, other.name)) subtract(next, other.grid);
      }
      if (propose(plan, target, next)) target.grid = next;
    }
    // Report suspect pairs without changing visibility or geometry.
    for (const a of masks) {
      if (a.name !== 'head' && a.name !== 'person') continue;
      const size = countMaskPixels(a.grid);
      for (const b of masks) {
        if (!['car', 'bus', 'truck', 'van', 'vehicle'].includes(b.name)) continue;
        const overlap = countOverlapPixels(a.grid, b.grid);
        if (overlap > 0 && overlap < size * 0.85) {
          plan.warnings.push('Kiểm tra ' + a.name + ' #' + a.state.clientID + ' và ' + b.name + ' #' + b.state.clientID);
        }
      }
    }
    return plan;
  }

  function snapshot(state) {
    return {
      clientID: state.clientID, serverID: state.serverID ?? null, labelID: state.label?.id,
      name: state.label?.name, group: groupID(state), points: [...state.points],
      locked: !!state.lock, hidden: !!state.hidden, outside: !!state.outside,
    };
  }

  function sameIdentity(state, item) {
    return !!state && state.shapeType === 'mask' && state.clientID === item.clientID &&
      (state.serverID ?? null) === item.serverID && state.label?.id === item.labelID &&
      state.label?.name === item.name && groupID(state) === item.group &&
      !!state.lock === item.locked && !!state.hidden === item.hidden && !!state.outside === item.outside;
  }

  function samePoints(a, b) {
    return Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);
  }

  // CVAT can trim empty rows/columns and rewrite runs when committing canvas.edited.
  // Equality requires the exact same nonempty set of image coordinates, including holes.
  function sameMaskPixels(a, b) {
    if (samePoints(a, b)) return true;
    const left = decodeMaskFromPoints(a);
    const right = decodeMaskFromPoints(b);
    if (!left || !right) return false;
    const size = countMaskPixels(left);
    return size > 0 && countMaskPixels(right) === size && countOverlapPixels(left, right) === size;
  }

  function context() {
    const store = findCvatReduxStore();
    const ann = store?.getState()?.annotation;
    const job = ann?.job?.instance;
    const frame = ann?.player?.frame?.number;
    const jobID = Number(location.pathname.match(/\/jobs\/(\d+)/)?.[1]);
    if (!job || ann?.job?.fetching || ann?.player?.frame?.fetching || !Number.isInteger(frame) || !Number.isInteger(jobID) || jobID !== Number(job.id) ||
        !Array.isArray(ann.annotations?.states)) return null;
    return { store, job, jobID, frame, filters: JSON.stringify(ann.annotations.filters || []), cfg: antispillSettings };
  }

  function currentStates(ctx) {
    const now = context();
    if (!now || now.store !== ctx.store || now.job !== ctx.job || now.frame !== ctx.frame ||
        now.jobID !== ctx.jobID || now.filters !== ctx.filters || now.cfg !== ctx.cfg) {
      throw new Error('Job, frame, bộ lọc hoặc quy tắc đã đổi.');
    }
    const states = ctx.store.getState().annotation.annotations.states.filter(s => s.shapeType === 'mask');
    if (states.some(s => !Number.isInteger(s.clientID) || (s.frame != null && s.frame !== ctx.frame)) ||
        new Set(states.map(s => s.clientID)).size !== states.length) throw new Error('Danh sách mask chưa ổn định.');
    return states;
  }

  async function refresh(ctx) {
    const { job, frame, store } = ctx;
    currentStates(ctx);
    const ann = store.getState().annotation.annotations;
    const states = await job.annotations.get(frame, false, ann.filters || []);
    let history;
    try { history = await job.actions.get(); } catch { history = ann.history; }
    currentStates(ctx);
    const z = states.map(s => Number.isFinite(s.zOrder) ? s.zOrder : 0);
    store.dispatch({
      type: 'UPDATE_ANNOTATIONS_SUCCESS',
      payload: { states, history, minZ: z.length ? Math.min(...z) : 0, maxZ: z.length ? Math.max(...z) : 0 },
    });
  }

  function verifiedState(ctx, item, undo) {
    const st = currentStates(ctx).find(s => s.clientID === item.clientID);
    if (!sameIdentity(st, item) || st.lock || !visibleMask(st) ||
        !sameMaskPixels(st.points, undo ? item.next : item.points)) {
      throw new Error('Mask #' + item.clientID + ' đã đổi, bị khóa hoặc đang ẩn.');
    }
    return st;
  }

  async function writePlan(ctx, edits, undo) {
    for (const item of edits) verifiedState(ctx, item, undo);
    let completed = 0;
    const history = undo ? lastCutUndo : { job: ctx.job, frame: ctx.frame, edits: [] };
    try {
      for (const item of edits) {
        const st = verifiedState(ctx, item, undo);
        const before = st.points;
        const next = undo ? item.points : item.next;
        st.points = [...next];
        try { await st.save(); }
        catch (err) {
          if (samePoints(st.points, next)) st.points = before;
          throw err;
        }
        completed++;
        if (undo) history.edits.pop();
        else history.edits.push(item);
        lastCutUndo = history.edits.length ? history : null;
      }
    } catch (err) {
      throw new Error('Đã lưu ' + completed + '/' + edits.length + ' mask. ' + err.message);
    } finally {
      if (completed) {
        try {
          await refresh(ctx);
          if (completed === edits.length) {
            for (const item of edits) verifiedState(ctx, item, !undo);
          }
        } catch (err) {
          if (completed === edits.length) {
            throw new Error('Đã gọi lưu ' + completed + ' mask nhưng chưa xác nhận được kết quả. Kiểm tra lại trước khi lưu job. ' + err.message);
          }
        }
      }
    }
  }

  async function runMaskAction(action, anchor = null) {
    if (realtimeTrimRunning) {
      showAntispillToast('Đang xử lý. Lần này không tự cắt.', 'warn');
      return;
    }
    realtimeTrimRunning = true;
    try {
      const ctx = context();
      if (!ctx) throw new Error('Không xác nhận được job CVAT. Không cắt mask.');
      if (action === 'undo') {
        if (!lastCutUndo) throw new Error('Không có lần cắt nào để hoàn tác.');
        if (ctx.job !== lastCutUndo.job || ctx.frame !== lastCutUndo.frame)
          throw new Error('Hãy quay lại đúng job và frame để hoàn tác.');
        const edits = [...lastCutUndo.edits].reverse();
        await writePlan(ctx, edits, true);
        showAntispillToast('Đã hoàn tác ' + edits.length + ' mask.', 'success');
        return;
      }

      let plan;
      if (action === 'finish') {
        // Only compare snapshots across an explicit brush finish, never on arbitrary Redux updates.
        const before = new Map(currentStates(ctx).map(st => [st.clientID, snapshot(st)]));
        const selected = ctx.store.getState().annotation.annotations.activatedStateID;
        const reportSkip = (reason) => {
          const name = anchor?.edited?.name || before.get(selected)?.name?.trim().toLowerCase();
          const prefix = ctx.cfg.fitHead && name === 'head' ? 'Khớp đầu · ' : 'Xử lý mask · ';
          if (anchor?.edited || name) showAntispillToast(prefix + reason, 'warn', 5500);
        };
        let mismatch = null;
        for (let attempt = 0; attempt < (anchor?.edited ? 25 : 12); attempt++) {
          await wait(100);
          if (anchor?.cancelled) return reportSkip('Đã hủy do có thao tác khác trước khi CVAT cập nhật xong.');
          const states = currentStates(ctx);
          const changed = [];
          for (const st of states) {
            const old = before.get(st.clientID);
            if (old && !sameIdentity(st, old)) return reportSkip('Có mask đã đổi nhãn, nhóm, khóa hoặc trạng thái hiển thị.');
            if (!old || !samePoints(st.points, old.points)) changed.push(st);
          }
          const edited = anchor?.edited;
          if (!changed.length && edited?.id == null) continue;
          if (changed.length > 1) return reportSkip('Nhiều mask cùng thay đổi. Không tự cắt.');
          // The edit can already be present in the first snapshot. Only a native
          // completion event may nominate a target without a Redux difference.
          const target = changed[0] || states.find(st => st.clientID === edited.id);
          if (!target) continue;
          const old = before.get(target.clientID);
          if (states.length !== before.size + (old ? 0 : 1) ||
              (!old && target.serverID != null) || !visibleMask(target) || target.lock) {
            return reportSkip('Không xác nhận được mask vừa sửa hoặc mask đang khóa.');
          }
          // A draw must create a new object. An edit must match the same ID.
          // Both must match the canvas pixels, including one-pixel changes.
          if (edited) {
            const wrongTarget = edited.id == null ? !!old :
              !old || edited.id !== target.clientID || edited.serverID !== old.serverID;
            if (wrongTarget || (edited.frame != null && edited.frame !== ctx.frame) ||
                (edited.name && edited.name !== target.label.name.trim().toLowerCase())) {
              return reportSkip('Đối tượng đã thay đổi. Không tự cắt.');
            }
            const points = target.points;
            if (mismatch && samePoints(points, mismatch)) continue;
            if (!sameMaskPixels(points, edited.points)) {
              mismatch = [...points];
              continue;
            }
          } else if (old && Number.isInteger(selected) && selected !== target.clientID) {
            return reportSkip('Không xác định được mask vừa sửa.');
          }
          plan = planEdit(states, target);
          break;
        }
        if (!plan) return reportSkip('Chưa nhận được mask trùng với nét vẽ từ CVAT. Giữ nguyên dữ liệu.');
      } else {
        plan = planFrame(currentStates(ctx), action === 'heads');
      }
      const { edits, warnings } = plan;
      const details = warnings.slice(0, 5).join('\n') + (warnings.length > 5 ? '\n… và ' + (warnings.length - 5) + ' cảnh báo khác.' : '');
      if (!edits.length) {
        if (warnings.length || plan.status || action !== 'finish') showAntispillToast(details || plan.status || 'Không có mask phù hợp để cắt.', warnings.length ? 'warn' : 'info', warnings.length ? 6000 : 2400);
        return;
      }
      const total = edits.reduce((n, e) => n + e.removed, 0);
      if (action !== 'finish') {
        const summary = edits.slice(0, 12).map(e => e.name + ' #' + e.clientID + ' · bỏ ' + e.removed + '/' + e.originalSize + ' px');
        if (edits.length > 12) summary.push('… và ' + (edits.length - 12) + ' mask khác.');
        if (!window.confirm(['Job #' + ctx.jobID + ' · Frame ' + ctx.frame, ...summary, details,
          'Cắt ' + total + ' px trên ' + edits.length + ' mask?'].filter(Boolean).join('\n'))) return;
      }
      await writePlan(ctx, edits, false);
      showAntispillToast('Đã cắt ' + total + ' px trên ' + edits.length + ' mask.' + (details ? '\n' + details : ''), details ? 'warn' : 'success', 5200);
    } catch (err) {
      showAntispillToast('Dừng xử lý. ' + err.message, 'warn', 6000);
    } finally {
      realtimeTrimRunning = false;
    }
  }

  let pendingFinish = null;
  function cancelPendingFinish() {
    if (pendingFinish) pendingFinish.cancelled = true;
  }

  function startFinish(edited = null) {
    if (antispillSettings.mode === 'off' && !antispillSettings.fitHead) return;
    if (pendingFinish && !pendingFinish.cancelled) {
      if (edited) {
        if (pendingFinish.edited && pendingFinish.edited.id !== edited.id) cancelPendingFinish();
        else pendingFinish.edited = edited;
      }
      return;
    }
    const ticket = { cancelled: false, edited };
    pendingFinish = ticket;
    void runMaskAction('finish', ticket).finally(() => {
      if (pendingFinish === ticket) pendingFinish = null;
    });
  }

  // CVAT emits non-bubbling events. Capture them before the Redux update, even
  // if the toolbox was closed without a click or a keyboard shortcut.
  document.addEventListener('canvas.drawn', event => {
    const state = event.detail?.state;
    if (pendingFinish?.cancelled || state?.shapeType !== 'mask' || state.clientID != null) return;
    if (!Array.isArray(state.points) || state.points.length < 5) return cancelPendingFinish();
    startFinish({ id: null, frame: state.frame, name: state.label?.name?.trim().toLowerCase(),
      points: [...state.points] });
  }, true);

  document.addEventListener('canvas.edited', event => {
    if (pendingFinish?.cancelled) return;
    const { state, points } = event.detail || {};
    if (state?.shapeType !== 'mask' || event.detail.operation === 'move') return;
    if (!visibleMask(state) || state.lock || !Array.isArray(points) || points.length < 5) {
      if (pendingFinish) cancelPendingFinish();
      showAntispillToast('Mask đang ẩn, bị khóa hoặc chưa có dữ liệu hợp lệ.', 'warn');
      return;
    }
    startFinish({ id: state.clientID, frame: state.frame, name: state.label.name.trim().toLowerCase(),
      serverID: state.serverID ?? null, points: [...points] });
  }, true);

  document.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return;
    const btn = event.target.closest('.cvat-brush-tools-finish');
    if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') startFinish();
  }, true);

  window.addEventListener('keydown', event => {
    if (event.repeat || event.isComposing || isEditing(event.target)) return;
    if ((event.ctrlKey || event.metaKey) && ['z', 'y', 's'].includes(event.key.toLowerCase())) cancelPendingFinish();
    if (event.key === 'Escape') cancelPendingFinish();
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.code !== 'KeyN') return;
    if ([...document.querySelectorAll('.cvat-brush-tools-toolbox')].some(isVisible)) startFinish();
  }, true);
  window.addEventListener('pointerdown', cancelPendingFinish, true);
  const cleanCurrentFrameMasks = () => runMaskAction('clean');
  const fitCurrentFrameHeads = () => runMaskAction('heads');
  const undoLastAntispillCut = () => runMaskAction('undo');

  function saveAntispillSettings(next) {
    antispillSettings = next;
    try {
      localStorage.setItem(ANTISPILL_STORAGE_KEY, JSON.stringify(next));
    } catch { /* optional */ }
    updateAntispillHeaderButton();
  }
  function showAntispillToast(text, tone = 'info', duration = 3800) {
    let wrap = document.getElementById('cvat-antispill-toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'cvat-antispill-toast-wrap';
      wrap.style.cssText = 'white-space:pre-line;position:fixed;bottom:18px;right:18px;z-index:2147483646;display:flex;flex-direction:column;gap:6px;pointer-events:none;font:12.5px "Segoe UI",system-ui,sans-serif;';
      (document.body || document.documentElement).appendChild(wrap);
    }
    const el = document.createElement('div');
    const palette = tone === 'success'
      ? { bg: '#065f46', bd: '#10b981', fg: '#ecfdf5' }
      : tone === 'warn'
        ? { bg: '#92400e', bd: '#f59e0b', fg: '#fffbeb' }
        : { bg: '#1e293b', bd: '#475569', fg: '#f8fafc' };
    el.style.cssText = `background:${palette.bg};border:1px solid ${palette.bd};color:${palette.fg};padding:8px 12px;border-radius:8px;font-weight:500;box-shadow:0 8px 24px rgba(0,0,0,0.35);max-width:360px;line-height:1.4;pointer-events:auto;`;
    el.textContent = text;
    wrap.appendChild(el);
    setTimeout(() => el.remove(), duration);
  }
  function updateAntispillHeaderButton() {
    const btn = document.getElementById('cvat-antispill-mode-button');
    if (!btn) return;
    // CRITICAL: skip DOM writes if mode is unchanged to prevent MutationObserver infinite loops!
    const modeKey = antispillSettings.mode + ':' + antispillSettings.fitHead;
    if (btn.dataset.antispillMode === modeKey) return;
    btn.dataset.antispillMode = modeKey;
    const meta = ANTISPILL_MODE_META[antispillSettings.mode];
    const mode = antispillSettings.mode;
    const head = antispillSettings.fitHead;
    btn.querySelector('svg path').setAttribute('d', HEADER_ICONS[mode]);
    btn.querySelector('[data-role="head"]').toggleAttribute('hidden', !head);
    btn.querySelector('[data-role="label"]').textContent = meta.label;
    btn.style.setProperty('--shortcut-ink', meta.color);
    btn.setAttribute('aria-label', meta.label + (head ? ' · Khớp đầu đang bật' : ''));
    btn.title = [
      meta.label + ' — ' + meta.hint,
      head ? 'Khớp đầu — ' + HEAD_HINT : '',
      'Nhấp hoặc nhấn Alt+M để đổi chế độ. Nhấp chuột phải để mở thiết lập xử lý mask.',
    ].filter(Boolean).join('\n');
  }

  function cycleAntispillMode() {
    const nextIdx = (ANTISPILL_MODE_ORDER.indexOf(antispillSettings.mode) + 1) % ANTISPILL_MODE_ORDER.length;
    const nextMode = ANTISPILL_MODE_ORDER[nextIdx];
    saveAntispillSettings({ ...antispillSettings, mode: nextMode });
    const meta = ANTISPILL_MODE_META[nextMode];
    showAntispillToast(`${meta.icon} ${meta.label}`, nextMode === 'clip_new' ? 'success' : nextMode === 'cut_others' ? 'warn' : 'info', 1800);
  }

  function toggleAntispillPopover(anchorEl) {
    if (antispillPopoverEl) {
      antispillPopoverEl.remove();
      antispillPopoverEl = null;
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    const pop = document.createElement('div');
    pop.id = 'cvat-antispill-popover';
    pop.style.cssText = `position:fixed;top:${Math.round(rect.bottom + 6)}px;left:${Math.max(8, Math.min(window.innerWidth - 332, Math.round(rect.left - 120)))}px;z-index:2147483647;width:324px;max-height:78vh;overflow-y:auto;background:#111827;border:1px solid #334155;border-radius:10px;padding:12px;color:#f1f5f9;font:12px "Segoe UI",system-ui,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,0.5);display:flex;flex-direction:column;gap:9px;`;

    const renderContent = () => {
      pop.replaceChildren();
      const header = document.createElement('div');
      header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #1f2937;padding-bottom:6px;';
      const title = document.createElement('strong');
      title.textContent = 'Thiết lập xử lý mask · 2.3.14';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'background:none;border:none;color:#94a3b8;font-size:16px;cursor:pointer;';
      closeBtn.onclick = () => { pop.remove(); antispillPopoverEl = null; };
      header.append(title, closeBtn);
      pop.appendChild(header);

      if (internalCVAT) {
        for (const [key, label, hint] of [
          ['fastBrush', 'Tăng tốc Brush và Eraser', 'Chỉ vẽ thêm nét mới khi kéo chuột.'],
          ['includeEraserRim', 'Xóa cả viền trắng của bút tẩy', 'Áp dụng cho Eraser ở mọi kích cỡ. Brush giữ nguyên nét vẽ của CVAT.'],
        ]) {
          const row = document.createElement('label');
          row.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;';
          row.title = hint;
          const check = document.createElement('input');
          check.type = 'checkbox';
          check.checked = antispillSettings[key];
          check.onchange = () => {
            saveAntispillSettings({ ...antispillSettings, [key]: check.checked });
            disableBrushPreview();
          };
          row.append(check, ' ' + label);
          pop.appendChild(row);
        }
      }

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:6px;';
      const cleanBtn = document.createElement('button');
      cleanBtn.type = 'button';
      cleanBtn.textContent = 'Xử lý chồng lấn';
      cleanBtn.title = 'Xem trước và xử lý phần chồng lấn giữa các mask đang hiển thị trong frame này.';
      cleanBtn.style.cssText = 'flex:1;padding:6px 8px;border-radius:6px;border:1px solid #10b981;background:#065f46;color:#ecfdf5;font-size:11.5px;font-weight:600;cursor:pointer;';
      cleanBtn.onclick = () => void cleanCurrentFrameMasks();
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.textContent = 'Hoàn tác';
      undoBtn.style.cssText = 'padding:6px 8px;border-radius:6px;border:1px solid #475569;background:#1e293b;color:#e2e8f0;font-size:11.5px;font-weight:600;cursor:pointer;';
      undoBtn.title = 'Khôi phục các mask đã thay đổi trong lần cắt gần nhất trên frame này.';
      undoBtn.onclick = () => void undoLastAntispillCut();
      actions.append(cleanBtn, undoBtn);
      pop.appendChild(actions);

      const fitBtn = cleanBtn.cloneNode(false);
      fitBtn.textContent = 'Căn chỉnh mask đầu';
      const fitKey = maskSettings['fit-heads'];
      if (fitKey) {
        const key = document.createElement('kbd');
        key.textContent = fitKey;
        key.style.cssText = 'margin-left:8px;padding:1px 5px;border:1px solid currentColor;border-radius:4px;font:11px "Segoe UI",sans-serif;';
        fitBtn.appendChild(key);
        fitBtn.setAttribute('aria-keyshortcuts', fitKey.replace('Ctrl+', 'Control+'));
      }
      fitBtn.title = 'Xem trước và căn chỉnh các mask đầu trong frame này. Chỉ áp dụng khi khớp ít nhất 80%.';
      fitBtn.onclick = () => void fitCurrentFrameHeads();
      const fitLabel = document.createElement('label');
      const fitCheck = document.createElement('input');
      fitCheck.type = 'checkbox';
      fitCheck.id = 'cvat-auto-fit-head';
      fitCheck.checked = !!antispillSettings.fitHead;
      fitCheck.onchange = () => saveAntispillSettings({ ...antispillSettings, fitHead: fitCheck.checked });
      fitLabel.title = HEAD_HINT + (maskSettings['toggle-fit'] ? ' Bật/tắt bằng ' + maskSettings['toggle-fit'] + '.' : '');
      fitLabel.append(fitCheck, ' Tự khớp đầu khi vẽ hoặc sửa, kể cả ở Free Draw. Giữ nguyên đầu nếu chưa xác định được đúng người.');
      pop.append(fitBtn, fitLabel);

      const wlTitle = document.createElement('div');
      wlTitle.style.cssText = 'font-size:10.5px;color:#94a3b8;font-weight:700;text-transform:uppercase;letter-spacing:.04em;';
      wlTitle.textContent = 'Cặp nhãn được phép đè nhau';
      pop.appendChild(wlTitle);

      const chips = document.createElement('div');
      chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;max-height:110px;overflow-y:auto;';
      for (const pair of antispillSettings.allowedPairs) {
        const chip = document.createElement('span');
        chip.style.cssText = 'display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border-radius:999px;background:#1e3a8a;border:1px solid #3b82f6;color:#dbeafe;font-size:10.5px;';
        chip.textContent = pair.replace('|', ' ↔ ');
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = '×';
        del.style.cssText = 'background:none;border:none;color:#bfdbfe;cursor:pointer;font-size:12px;padding:0;';
        del.onclick = () => {
          saveAntispillSettings({ ...antispillSettings, allowedPairs: antispillSettings.allowedPairs.filter((p) => p !== pair) });
          renderContent();
        };
        if (pair !== 'head|person') chip.appendChild(del);
        chips.appendChild(chip);
      }
      pop.appendChild(chips);

      const form = document.createElement('form');
      form.style.cssText = 'display:flex;gap:4px;';
      const inA = document.createElement('input');
      inA.type = 'text';
      inA.placeholder = 'Nhãn 1';
      inA.style.cssText = 'flex:1;min-width:0;padding:4px 6px;border-radius:5px;border:1px solid #334155;background:#0f172a;color:#f1f5f9;font-size:11px;';
      const inB = document.createElement('input');
      inB.type = 'text';
      inB.placeholder = 'Nhãn 2';
      inB.style.cssText = inA.style.cssText;
      const addBtn = document.createElement('button');
      addBtn.type = 'submit';
      addBtn.textContent = 'Thêm';
      addBtn.style.cssText = 'padding:4px 8px;border-radius:5px;border:none;background:#2563eb;color:#fff;font-size:11px;font-weight:600;cursor:pointer;';
      form.onsubmit = (e) => {
        e.preventDefault();
        const a = inA.value.trim();
        const b = inB.value.trim();
        if (!a || !b) return;
        const p = normalizeLabelPair(a, b);
        if (!antispillSettings.allowedPairs.includes(p)) {
          saveAntispillSettings({ ...antispillSettings, allowedPairs: [...antispillSettings.allowedPairs, p] });
        }
        renderContent();
      };
      form.append(inA, inB, addBtn);
      pop.appendChild(form);

      const sameLbl = document.createElement('label');
      sameLbl.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:pointer;font-size:11.5px;';
      const sameChk = document.createElement('input');
      sameChk.type = 'checkbox';
      sameChk.checked = antispillSettings.applySameLabel;
      sameChk.onchange = () => saveAntispillSettings({ ...antispillSettings, applySameLabel: sameChk.checked });
      const sameTxt = document.createElement('span');
      sameTxt.textContent = 'Tách cả mask cùng nhãn';
      sameLbl.append(sameChk, sameTxt);
      pop.appendChild(sameLbl);

      const cutRow = document.createElement('label');
      cutRow.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:11.5px;';
      const cutLbl = document.createElement('span');
      cutLbl.textContent = 'Cắt tối đa khi bấm nút';
      const cutSlider = document.createElement('input');
      cutSlider.type = 'range';
      cutSlider.setAttribute('aria-label', cutLbl.textContent);
      cutSlider.min = '5';
      cutSlider.max = '100';
      cutSlider.step = '5';
      cutSlider.value = String(antispillSettings.maxCutPercent);
      cutSlider.style.cssText = 'flex:1;min-width:0;';
      const cutVal = document.createElement('span');
      cutVal.style.cssText = 'min-width:34px;text-align:right;font-family:monospace;';
      cutVal.textContent = `${antispillSettings.maxCutPercent}%`;
      cutSlider.oninput = () => {
        const v = Number(cutSlider.value);
        cutVal.textContent = `${v}%`;
        saveAntispillSettings({ ...antispillSettings, maxCutPercent: v });
      };
      cutRow.append(cutLbl, cutSlider, cutVal);
      pop.appendChild(cutRow);

      const hint = document.createElement('div');
      hint.style.cssText = 'font-size:10.5px;color:#94a3b8;line-height:1.35;';
      const ctx = context();
      hint.textContent = ctx
        ? 'Job #' + ctx.jobID + ' · Frame ' + ctx.frame + ' · Khi nhấn ✓ hoặc N, mọi mask được xử lý tự động, không giới hạn tỉ lệ cắt. Chỉ hai nút xử lý cả frame mới áp dụng giới hạn và hỏi xác nhận.'
        : 'Không xác nhận được job. Tạm dừng cắt mask.';
      pop.appendChild(hint);
    };

    renderContent();
    document.body.appendChild(pop);
    antispillPopoverEl = pop;
  }

  // Chặn chọn chữ vô tình trên CVAT; giữ Alt để chọn chữ và mở menu copy.
  const COPY_MODE_CLASS = 'cvat-shortcuts-copy-mode';
  function setCopyMode(enabled) {
    document.documentElement?.classList.toggle(COPY_MODE_CLASS, enabled);
  }

  function installSelectionGuard() {
    const style = document.createElement('style');
    style.textContent = `
      button.cvat-shortcuts-toolbar-item {
        box-sizing: border-box; display: inline-flex; flex: 0 0 auto; flex-direction: column;
        align-items: center; justify-content: center; align-self: center; gap: 2px;
        width: max-content; min-width: max-content; max-width: none; height: 44px;
        margin: 0 2px; padding: 2px 7px; white-space: nowrap; text-align: center;
        font: 600 12px/16px "Segoe UI", Arial, sans-serif; letter-spacing: normal;
        background: transparent; border: 1px solid transparent; border-radius: 5px;
        color: var(--shortcut-ink, inherit); cursor: pointer;
      }
      button.cvat-shortcuts-toolbar-item [data-role="icon"] {
        display: inline-flex; align-items: center; gap: 4px; height: 19px; flex: none;
      }
      button.cvat-shortcuts-toolbar-item svg { display: block; width: 19px; height: 19px; flex: none; }
      button.cvat-shortcuts-toolbar-item [data-role="label"] {
        flex: none; white-space: nowrap; font: inherit; width: max-content; margin: 0;
      }
      button.cvat-shortcuts-toolbar-item [data-role="head"] {
        font: 600 10px/14px "Segoe UI", Arial, sans-serif; padding: 0 4px; border-radius: 4px;
        background: color-mix(in srgb, currentColor 12%, transparent);
      }
      button.cvat-shortcuts-toolbar-item [hidden] { display: none; }
      button.cvat-shortcuts-toolbar-item:hover {
        background: color-mix(in srgb, currentColor 8%, transparent);
        border-color: color-mix(in srgb, currentColor 20%, transparent);
      }
      button.cvat-shortcuts-toolbar-item:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
      html:not(.${COPY_MODE_CLASS}), html:not(.${COPY_MODE_CLASS}) * {
        -webkit-user-select: none !important;
        user-select: none !important;
      }
      html:not(.${COPY_MODE_CLASS}) :is(input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])),
      html:not(.${COPY_MODE_CLASS}) :is([role="textbox"], [contenteditable]:not([contenteditable="false"])) *,
      html.${COPY_MODE_CLASS}, html.${COPY_MODE_CLASS} * {
        -webkit-user-select: text !important;
        user-select: text !important;
      }
    `;
    document.documentElement.appendChild(style);
  }
  if (document.documentElement) installSelectionGuard();
  else document.addEventListener('DOMContentLoaded', installSelectionGuard, { once: true });

  window.addEventListener('keydown', (event) => {
    setCopyMode(event.altKey || event.key === 'Alt');
    // Alt+M: đổi nhanh chế độ Preserve / Overwrite / Free Draw
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.repeat && event.key.toLowerCase() === 'm' && !isEditing(event.target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      cycleAntispillMode();
      return;
    }
    // Giữ Ctrl+A trong ô nhập; ngoài ô nhập không chọn toàn bộ chữ trên trang.
    if ((event.ctrlKey || event.metaKey) && !event.altKey &&
      (event.code === 'KeyA' || event.key.toLowerCase() === 'a') &&
      !isEditing(event.target)) event.preventDefault();
  }, true);
  window.addEventListener('keyup', (event) => {
    setCopyMode(event.altKey && event.key !== 'Alt');
  }, true);
  window.addEventListener('blur', () => setCopyMode(false));

  window.addEventListener('selectstart', (event) => {
    const target = event.target instanceof Element ? event.target : event.target?.parentElement;
    if (!document.documentElement?.classList.contains(COPY_MODE_CLASS) &&
      !isEditing(target)) event.preventDefault();
  }, true);

  window.addEventListener('contextmenu', (event) => {
    if (event.target instanceof Element && event.target.closest('#cvat-antispill-mode-button')) return;
    if (!event.altKey && !isEditing(event.target)) event.preventDefault();
    // Không chặn propagation: CVAT vẫn nhận chuột phải để thao tác annotation.
  }, true);

  function isVisible(element) {
    return Boolean(
      element &&
      element.getClientRects().length &&
      getComputedStyle(element).visibility !== 'hidden'
    );
  }

  // Nhấp đúp chuột trái trên mask -> Shift + nhấp đúp mặc định của CVAT.
  window.addEventListener('dblclick', (event) => {
    if (
      event.button !== 0 ||
      event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
      !(event.target instanceof Element)
    ) return;

    // CVAT vẽ mask bằng SVG <image>; không áp dụng cho polygon/rectangle.
    const mask = event.target.closest('image.cvat_canvas_shape');
    if (
      !mask ||
      mask.namespaceURI !== 'http://www.w3.org/2000/svg' ||
      !mask.closest('#cvat_canvas_content, #cvat_canvas_masks_content')
    ) return;

    try {
      // Giữ nguyên sự kiện và tọa độ; để CVAT tự xử lý Edit mask.
      Object.defineProperty(event, 'shiftKey', {
        value: true,
        configurable: true,
      });
    } catch (error) {
      console.warn('[CVAT] Không chuyển được nhấp đúp sang Edit mask:', error);
    }
  }, true);

  // Ctrl hoặc Shift + lăn lên tăng 2; lăn xuống giảm 5.
  const BRUSH_WHEEL_INCREASE = 2;
  const BRUSH_WHEEL_DECREASE = 5;

  // Ctrl/Shift + lăn: chỉnh brush khi toolbox mở; Ctrl luôn chặn zoom.
  window.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && !event.shiftKey) return;

    if (event.ctrlKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    if (
      event.altKey || event.metaKey ||
      event.deltaY === 0 ||
      !(event.target instanceof Element) ||
      !event.target.closest('#cvat_canvas_wrapper, .cvat-brush-tools-toolbox')
    ) return;

    const toolbox = [...document.querySelectorAll('.cvat-brush-tools-toolbox')]
      .find(isVisible);
    const input = toolbox?.querySelector(
      '.cvat-brush-tools-brush-size input'
    );

    if (
      !(input instanceof HTMLInputElement) ||
      !isVisible(input) || input.disabled || input.readOnly
    ) return;

    // Shift chỉ chặn cuộn khi đang có ô chỉnh brush dùng được.
    if (!event.ctrlKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    const current = Number(input.value);
    if (!input.value.trim() || !Number.isFinite(current)) return;

    const minimum = Number(input.getAttribute('aria-valuemin') ?? input.min);
    const maximumText = input.getAttribute('aria-valuemax') ?? input.max;
    const maximum = maximumText ? Number(maximumText) : Infinity;
    const lower = Number.isFinite(minimum) ? Math.max(1, minimum) : 1;
    const upper = Number.isFinite(maximum) ? maximum : Infinity;
    const adjustment = event.deltaY < 0 ? BRUSH_WHEEL_INCREASE : -BRUSH_WHEEL_DECREASE;
    const next = Math.min(upper, Math.max(lower,
      Math.round(current) + adjustment
    ));

    if (next === current) return;

    // Đi qua ô Brush size để React/CVAT cập nhật kích thước brush thật.
    setNativeValue(input, String(next));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, { capture: true, passive: false });

  // Hotstring "tr=" -> "licenseplate" + Enter (thay cho AHK)
  const TRIGGER = 'tr=';
  const REPLACEMENT = 'licenseplate';
  const TEXT_FIELD =
    'input:not([type]), input[type="text"], input[type="search"], textarea';

  function setNativeValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  }

  function pressEnter(el) {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(
        new KeyboardEvent(type, {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        })
      );
    }
  }

  document.addEventListener(
    'input',
    (event) => {
      if (event.inputType !== 'insertText') return;

      const el = event.target;
      if (!(el instanceof Element) || !el.matches(TEXT_FIELD)) return;

      const caret = el.selectionStart;
      if (caret === null) return;

      const start = caret - TRIGGER.length;
      if (start < 0) return;
      if (el.value.slice(start, caret).toLowerCase() !== TRIGGER) return;

      setNativeValue(
        el,
        el.value.slice(0, start) + REPLACEMENT + el.value.slice(caret)
      );
      const end = start + REPLACEMENT.length;
      el.setSelectionRange(end, end);
      el.dispatchEvent(new Event('input', { bubbles: true }));

      setTimeout(() => pressEnter(el), 0);
    },
    true
  );

  function findDropdown(input) {
    const listId =
      input.getAttribute('aria-controls') ||
      input.getAttribute('aria-owns');

    if (!listId) return null;

    for (const id of listId.split(/\s+/)) {
      const dropdown = document.getElementById(id)
        ?.closest('.ant-select-dropdown');

      if (isVisible(dropdown)) return dropdown;
    }

    return null;
  }

  function setSearch(input, value) {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    ).set;

    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function closeSearch(input) {
    if (!input?.isConnected) return;

    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true,
    }));

    input.blur();
  }

  // Đổi nhãn của object đang chọn thành licenseplate.
  async function switchActiveObjectToLabel(labelName) {
    if (switchingLicenseplate) return;

    const activeObjects = document.querySelectorAll(
      '.cvat-objects-sidebar-state-active-item'
    );

    if (activeObjects.length !== 1) {
      console.warn('[CVAT] Hãy chọn một object trong tab Objects.');
      return;
    }

    const activeObject = activeObjects[0];
    const selector = activeObject.querySelector(
      '.cvat-objects-sidebar-state-item-label-selector'
    );

    if (
      !selector ||
      selector.classList.contains('ant-select-disabled')
    ) return;

    const input = selector.querySelector('input');

    if (!input || input.disabled) return;

    switchingLicenseplate = true;

    try {
      if (!selector.classList.contains('ant-select-open')) {
        const button =
          selector.querySelector('.ant-select-selector') || input;

        button.dispatchEvent(new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          view: window,
        }));
      }

      let dropdown = null;

      for (let attempt = 0; attempt < 20; attempt++) {
        await wait(50);

        if (
          !selector.isConnected ||
          !activeObject.classList.contains(
            'cvat-objects-sidebar-state-active-item'
          )
        ) return;

        dropdown = findDropdown(input);
        if (dropdown) break;
      }

      if (!dropdown) {
        console.warn('[CVAT] Không mở được menu chọn nhãn.');
        return;
      }

      input.focus();
      setSearch(input, labelName);

      for (let attempt = 0; attempt < 30; attempt++) {
        await wait(50);

        if (
          !selector.isConnected ||
          !activeObject.classList.contains(
            'cvat-objects-sidebar-state-active-item'
          )
        ) return;

        dropdown = findDropdown(input);
        if (!dropdown) continue;

        const option = [
          ...dropdown.querySelectorAll('.ant-select-item-option'),
        ].find((item) => {
          const name =
            item.getAttribute('title') ||
            item.querySelector('.ant-select-item-option-content')
              ?.textContent ||
            item.textContent ||
            '';

          return (
            name.trim().toLowerCase() === labelName.trim().toLowerCase() &&
            isVisible(item) &&
            !item.classList.contains('ant-select-item-option-disabled')
          );
        });

        if (!option) continue;

        option.dispatchEvent(new MouseEvent('mousedown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          view: window,
        }));

        option.click();
        await wait(50);
        return;
      }

      console.warn('[CVAT] Không tìm thấy nhãn:', labelName);
    } catch (error) {
      console.error('[CVAT] Lỗi chọn nhãn:', error);
    } finally {
      closeSearch(input);
      switchingLicenseplate = false;
    }
  }

  // Bảng phím được lưu riêng theo từng origin của CVAT.
  const STORAGE_KEY = 'cvat-shortcuts-label-settings-v1';
  const defaults = [
    ...Object.entries({ y:'1', s:'2', u:'3', o:'4', '0':'0', '1':'1', '2':'2', '3':'3', '4':'4', '5':'5', '6':'6', '7':'7', '8':'8', '9':'9' })
      .map(([key, value]) => ({ shortcut: key.toUpperCase(), type: 'number', value })),
    { shortcut: 'Alt+3', type: 'number', value: '3' },
    { shortcut: 'Alt+2', type: 'number', value: '4' },
    { shortcut: 'Shift+S', type: 'number', value: '0' },
    { shortcut: 'Alt+`', type: 'name', value: 'licenseplate' },
  ];
  const keyName = (event) => {
    const code = event.code;
    const key = /^Key[A-Z]$/.test(code) ? code.slice(3) :
      /^Digit[0-9]$/.test(code) ? code.slice(5) :
      code === 'Backquote' ? '`' : event.key.length === 1 ? event.key.toUpperCase() : event.key;
    if (['Control', 'Alt', 'Shift', 'Meta', 'Unidentified'].includes(key)) return '';
    return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta', key].filter(Boolean).join('+');
  };
  const isMouseShortcut = value => /(?:^|\+)Mouse(?:Left|Middle|Right|Back|Forward)$/.test(value);
  function loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (Array.isArray(saved) && saved.every(x => x && typeof x.shortcut === 'string' && ['number', 'name'].includes(x.type) && typeof x.value === 'string')) return saved.filter(row => !isMouseShortcut(row.shortcut));
    } catch (error) { console.warn('[CVAT] Không đọc được cấu hình:', error); }
    return defaults.map(x => ({ ...x }));
  }
  let shortcuts = loadSettings();
  const MASK_STORAGE_KEY = 'cvat-shortcuts-mask-settings-v1';
  const maskActions = [
    ['finish', 'Hoàn tất (✓)', 'Alt+Enter'],
    ['brush', 'Brush — tô mask', 'B'],
    ['eraser', 'Eraser — xóa mask', 'E'],
    ['polygon-plus', 'Polygon — thêm vùng', 'Q'],
    ['polygon-minus', 'Polygon — bớt vùng', 'R'],
    ['form', 'Đổi Circle / Square', 'Alt+Q'],
    ['rectangle', 'Draw rectangle', ''],
    ['clean-frame', 'Xử lý chồng lấn', ''],
    ['fit-heads', 'Căn chỉnh mask đầu', 'Alt+H'],
    ['toggle-fit', 'Bật/tắt tự khớp đầu', ''],
  ];
  const maskDefaults = Object.fromEntries(maskActions.map(([id, , key]) => [id, key]));
  let maskSettings = { ...maskDefaults };
  try {
    const saved = JSON.parse(localStorage.getItem(MASK_STORAGE_KEY));
    if (saved && typeof saved === 'object') {
      for (const [id] of maskActions) {
        if (typeof saved[id] === 'string') maskSettings[id] = isMouseShortcut(saved[id]) ? '' : saved[id];
      }
    }
  } catch (error) { console.warn('[CVAT] Không đọc được cấu hình mask:', error); }
  // Leave an existing custom binding in place when upgrading from older versions.
  const fitKey = maskSettings['fit-heads'];
  if (fitKey && (shortcuts.some(item => item.shortcut === fitKey) ||
      maskActions.some(([id]) => id !== 'fit-heads' && maskSettings[id] === fitKey))) {
    maskSettings['fit-heads'] = '';
  }

  function openSettings() {
    if (document.getElementById('cvat-shortcut-settings')) return;
    const overlay = document.createElement('div');
    overlay.id = 'cvat-shortcut-settings';
    overlay.innerHTML = `<style>
      #cvat-shortcut-settings { position:fixed; inset:0; z-index:2147483647; display:flex; align-items:center; justify-content:center; padding:16px; background:rgba(20,29,43,.48); backdrop-filter:blur(5px); font:14px 'Segoe UI',sans-serif; color:#202735; }
      #cvat-shortcut-settings * { box-sizing:border-box; }
      #cvat-shortcut-settings .shortcut-dialog { width:min(720px,100%); max-height:min(820px,90vh); display:flex; flex-direction:column; background:#f9fafc; border:1px solid rgba(255,255,255,.85); border-radius:16px; box-shadow:0 24px 70px rgba(14,28,50,.3); overflow:hidden; }
      #cvat-shortcut-settings .shortcut-header { padding:24px 26px 16px; }
      #cvat-shortcut-settings h3 { margin:0 0 7px; font-size:21px; font-weight:650; color:#172033; }
      #cvat-shortcut-settings .shortcut-help { margin:0; color:#627084; line-height:1.5; }
      #cvat-shortcut-settings .shortcut-table { overflow:auto; padding:0 26px 6px; }
      #cvat-shortcut-settings .shortcut-columns, #cvat-shortcut-settings .shortcut-row { display:grid; grid-template-columns:minmax(105px,1fr) minmax(110px,1fr) minmax(135px,2fr) 44px; gap:10px; align-items:center; }
      #cvat-shortcut-settings .shortcut-columns { padding:8px 3px; color:#718096; font-size:12px; font-weight:600; }
      #cvat-shortcut-settings .shortcut-row { padding:7px 0; border-top:1px solid #e9edf3; }
      #cvat-shortcut-settings input, #cvat-shortcut-settings select { width:100%; min-width:0; height:38px; padding:0 11px; border:1px solid #d5dce6; border-radius:7px; background:#fff; color:#263247; font:inherit; outline:none; transition:border-color .15s,box-shadow .15s; }
      #cvat-shortcut-settings input:focus, #cvat-shortcut-settings select:focus { border-color:#3178d4; box-shadow:0 0 0 3px rgba(49,120,212,.14); }
      #cvat-shortcut-settings input[readonly] { cursor:pointer; font-weight:600; color:#245a9c; }
      #cvat-shortcut-settings button { font:600 13px 'Segoe UI',sans-serif; cursor:pointer; border:1px solid #d7dee8; border-radius:7px; background:#fff; color:#334155; padding:9px 14px; transition:background .15s, border-color .15s; }
      #cvat-shortcut-settings button:hover { background:#f0f5fc; border-color:#b8c9df; }
      #cvat-shortcut-settings .shortcut-remove { padding:7px 0; color:#8a5360; font-size:18px; line-height:20px; }
      #cvat-shortcut-settings .shortcut-remove:hover { background:#fff0f1; border-color:#f3c4c8; color:#bd3445; }
      #cvat-shortcut-settings .shortcut-message { margin:0; padding:0 26px; color:#bd3445; font-size:13px; }
      #cvat-shortcut-settings .shortcut-message:empty { display:none; }
      #cvat-shortcut-settings .shortcut-footer { display:flex; gap:8px; align-items:center; flex-wrap:wrap; padding:16px 26px 22px; }
      #cvat-shortcut-settings .shortcut-footer .shortcut-save { margin-left:auto; background:#1769c2; border-color:#1769c2; color:white; }
      #cvat-shortcut-settings .shortcut-footer .shortcut-save:hover { background:#125aa9; }
      @media (max-width:560px) { #cvat-shortcut-settings .shortcut-header { padding:20px 16px 12px; } #cvat-shortcut-settings .shortcut-table { padding:0 16px; } #cvat-shortcut-settings .shortcut-columns, #cvat-shortcut-settings .shortcut-row { grid-template-columns:minmax(65px,1fr) minmax(80px,1fr) minmax(80px,1.3fr) 36px; gap:5px; } #cvat-shortcut-settings input, #cvat-shortcut-settings select { padding:0 5px; font-size:12px; } #cvat-shortcut-settings .shortcut-footer { padding:14px 16px 18px; } }
    </style>`;
    const box = document.createElement('div');
    box.className = 'shortcut-dialog';
    overlay.appendChild(box);
    const header = document.createElement('div'); header.className = 'shortcut-header'; box.appendChild(header);
    const title = document.createElement('h3'); title.textContent = 'Cài đặt phím tắt'; header.appendChild(title);
    const help = document.createElement('p'); help.className = 'shortcut-help'; help.textContent = 'Nhấp vào ô phím rồi nhấn phím hoặc tổ hợp phím muốn gán. Số CVAT là nhãn tương ứng Ctrl+0 đến Ctrl+9; tên label phải khớp tên trong task. Cấu hình lưu riêng cho từng địa chỉ CVAT.'; header.appendChild(help);
    const table = document.createElement('div'); table.className = 'shortcut-table'; box.appendChild(table);
    const message = document.createElement('p'); message.className = 'shortcut-message'; box.appendChild(message);
    const footer = document.createElement('div'); footer.className = 'shortcut-footer'; box.appendChild(footer);
    let rows = shortcuts.map(x => ({ ...x }));
    function bindShortcut(input, update) {
      input.placeholder = 'Nhấn phím để gán';
      input.addEventListener('keydown', e => {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat) return;
        const clear = ['Backspace', 'Delete'].includes(e.key);
        const name = clear ? '' : keyName(e);
        if (!clear && !name) return;
        input.value = name;
        update(name);
        input.blur();
      });
    }
    let maskDraft = { ...maskSettings };
    function render() {
      table.replaceChildren();
      const maskTitle = document.createElement('h3'); maskTitle.textContent = 'Edit mask / DPM'; maskTitle.style.cssText = 'font-size:16px;margin:18px 0 8px'; table.appendChild(maskTitle);
      const note = document.createElement('p'); note.textContent = 'Các phím vẽ chỉ dùng khi thanh mask mở. Bạn có thể căn chỉnh đầu, xử lý chồng lấn và bật/tắt tự khớp ngay trên màn hình annotation. Nhấn Alt+M để đổi chế độ, Backspace hoặc Delete để xóa phím đã gán.'; note.className = 'shortcut-help'; table.appendChild(note);
      for (const [id, label] of maskActions) {
        const line = document.createElement('div'); line.className = 'shortcut-row'; line.style.gridTemplateColumns = '1fr 160px';
        const text = document.createElement('span'); text.textContent = label;
        const input = document.createElement('input'); input.readOnly = true; input.value = maskDraft[id]; input.placeholder = 'Chưa gán'; input.setAttribute('aria-label', label);
        bindShortcut(input, name => { maskDraft[id] = name; });
        line.append(text, input); table.appendChild(line);
      }
      const labelTitle = document.createElement('h3'); labelTitle.textContent = 'Đổi label'; labelTitle.style.cssText = 'font-size:16px;margin:22px 0 8px'; table.appendChild(labelTitle);

      const columns = document.createElement('div'); columns.className = 'shortcut-columns';
      for (const text of ['Phím tắt', 'Loại', 'Giá trị', '']) { const item = document.createElement('span'); item.textContent = text; columns.appendChild(item); }
      table.appendChild(columns);
      rows.forEach((row, index) => {
        const line = document.createElement('div'); line.className = 'shortcut-row';
        const key = document.createElement('input'); key.type = 'text'; key.readOnly = true; key.value = row.shortcut; key.placeholder = 'Bấm phím'; key.title = 'Nhấp vào đây rồi bấm tổ hợp phím';
        bindShortcut(key, name => { row.shortcut = name; });
        const type = document.createElement('select');
        for (const [value, label] of [['number', 'Số CVAT'], ['name', 'Tên label']]) { const opt = document.createElement('option'); opt.value = value; opt.textContent = label; type.appendChild(opt); }
        type.value = row.type; type.addEventListener('change', () => { row.type = type.value; value.placeholder = row.type === 'name' ? 'Tên label chính xác' : 'Số từ 0 đến 9'; });
        const value = document.createElement('input'); value.type = 'text'; value.value = row.value; value.placeholder = row.type === 'name' ? 'Tên label chính xác' : 'Số từ 0 đến 9'; value.addEventListener('input', () => { row.value = value.value; });
        const remove = document.createElement('button'); remove.textContent = '×'; remove.className = 'shortcut-remove'; remove.title = 'Xóa dòng'; remove.setAttribute('aria-label', 'Xóa dòng'); remove.onclick = () => { rows.splice(index, 1); render(); };
        line.append(key, type, value, remove); table.appendChild(line);
      });
    }
    function button(text, action, className = '') { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; b.className = className; b.onclick = action; footer.appendChild(b); }
    button('Thêm dòng', () => { rows.push({ shortcut:'', type:'name', value:'' }); render(); });
    button('Mặc định', () => { rows = defaults.map(x => ({ ...x })); maskDraft = { ...maskDefaults }; message.textContent = ''; render(); });
    button('Thiết lập xử lý mask', () => {
      const anchor = document.getElementById('cvat-antispill-mode-button') || box;
      overlay.remove();
      toggleAntispillPopover(anchor);
    });
    button('Đóng', () => overlay.remove());
    button('Lưu thay đổi', () => {
      const maskKeys = maskActions.map(([id]) => maskDraft[id]).filter(Boolean);
      if (new Set(maskKeys).size !== maskKeys.length) { message.textContent = 'Phím trong Edit mask bị trùng.'; return; }
      const seen = new Set();
      for (const row of rows) {
        row.value = row.value.trim();
        if (!row.shortcut || !row.value || (row.type === 'number' && !/^[0-9]$/.test(row.value))) { message.textContent = 'Hãy nhập phím và giá trị hợp lệ; số CVAT phải từ 0 đến 9.'; return; }
        if (seen.has(row.shortcut)) { message.textContent = 'Phím bị trùng: ' + row.shortcut; return; }
        if (maskKeys.includes(row.shortcut)) { message.textContent = 'Phím ' + row.shortcut + ' đang dùng cho công cụ mask; hãy chọn phím khác.'; return; }
        seen.add(row.shortcut);
      }
      try { localStorage.setItem(MASK_STORAGE_KEY, JSON.stringify(maskDraft)); localStorage.setItem(STORAGE_KEY, JSON.stringify(rows)); maskSettings = { ...maskDraft }; shortcuts = rows.map(x => ({ ...x })); overlay.remove(); }
      catch (error) { message.textContent = 'Không lưu được cấu hình: ' + error.message; }
    }, 'shortcut-save');
    overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
    document.body.appendChild(overlay); render();
  }

  const HEADER_ICONS = {
    clip_new: 'M12 2 3.5 5v6c0 5.1 3.6 9.1 8.5 11 4.9-1.9 8.5-5.9 8.5-11V5Z M8 11.8l2.8 2.8L16.5 9',
    cut_others: 'M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M8.3 8 21 20 M8.3 16 21 4',
    off: 'M12 2v9 M6.5 5.5a9 9 0 1 0 11 0',
    keyboard: 'M4 4.5h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2Z M6 9h.2 M10 9h.2 M14 9h.2 M18 9h.2 M6 12h.2 M10 12h.2 M14 12h.2 M18 12h.2 M8 15.5h8',
  };

  function makeHeaderButton(id, labelText, iconName) {
    const button = document.createElement('button');
    button.id = id;
    button.type = 'button';
    // The native CVAT header button has a fixed square width and wraps long labels.
    button.className = 'cvat-shortcuts-toolbar-item';
    const top = document.createElement('span');
    top.dataset.role = 'icon';
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    for (const [name, value] of Object.entries({
      viewBox: '0 0 24 24', width: 19, height: 19, fill: 'none', stroke: 'currentColor',
      'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
    })) svg.setAttribute(name, value);
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', HEADER_ICONS[iconName]);
    svg.append(path);
    top.append(svg);
    if (id === 'cvat-antispill-mode-button') {
      const badge = document.createElement('span');
      badge.dataset.role = 'head';
      badge.textContent = 'Khớp đầu';
      badge.title = HEAD_HINT;
      badge.setAttribute('hidden', '');
      top.append(badge);
    }
    const label = document.createElement('span');
    label.dataset.role = 'label';
    label.textContent = labelText;
    button.append(top, label);
    return button;
  }

  function installSettingsButton() {
    const fullscreen = document.querySelector('.cvat-annotation-header-fullscreen-button');
    if (!fullscreen || !fullscreen.parentElement) return;

    // Nút chuyển chế độ Preserve / Overwrite / Free Draw ngay trên thanh công cụ ngang CVAT
    let modeButton = document.getElementById('cvat-antispill-mode-button');
    if (!modeButton) {
      modeButton = makeHeaderButton('cvat-antispill-mode-button', '', antispillSettings.mode);
      modeButton.onclick = cycleAntispillMode;
      modeButton.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleAntispillPopover(modeButton);
      };
    }

    let button = document.getElementById('cvat-shortcut-settings-button');
    if (!button) {
      button = makeHeaderButton('cvat-shortcut-settings-button', 'Phím tắt', 'keyboard');
      button.title = 'Cấu hình phím tắt đổi label';
      button.onclick = openSettings;
    }

    if (button.parentElement !== fullscreen.parentElement || button.nextElementSibling !== fullscreen) {
      fullscreen.before(button);
    }
    if (modeButton.parentElement !== fullscreen.parentElement || modeButton.nextElementSibling !== button) {
      button.before(modeButton);
      updateAntispillHeaderButton();
    } else if (!modeButton.dataset.antispillMode) {
      updateAntispillHeaderButton();
    }
  }

  function observeSettingsButton() {
    installSettingsButton();
    let lastPath = location.pathname;
    new MutationObserver(() => {
      installSettingsButton();
      if (location.pathname !== lastPath) {
        lastPath = location.pathname;
        disableBrushPreview();
        cancelPendingFinish();
        lastCutUndo = null;
        if (antispillPopoverEl) {
          antispillPopoverEl.remove();
          antispillPopoverEl = null;
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', observeSettingsButton, { once:true });
  else observeSettingsButton();

  let switchingBrushForm = false;

  function findBrushFormSelector() {
    const toolbox = [...document.querySelectorAll('.cvat-brush-tools-toolbox')]
      .find(isVisible);
    if (!toolbox) return null;

    return [...toolbox.querySelectorAll('.ant-select')].find((selector) => {
      const selected = selector.querySelector('.ant-select-selection-item');
      const name = (selected?.textContent || '').trim().toLowerCase();
      return isVisible(selector) &&
        !selector.classList.contains('ant-select-disabled') &&
        (name === 'circle' || name === 'square');
    }) || null;
  }

  async function toggleBrushForm(selector) {
    if (switchingBrushForm) return;
    const input = selector.querySelector('input');
    const selected = selector.querySelector('.ant-select-selection-item');
    const current = (selected?.textContent || '').trim().toLowerCase();
    if (!input || input.disabled || !['circle', 'square'].includes(current)) return;

    const next = current === 'circle' ? 'square' : 'circle';
    const previousFocus = document.activeElement;
    switchingBrushForm = true;

    try {
      if (!selector.classList.contains('ant-select-open')) {
        (selector.querySelector('.ant-select-selector') || input)
          .dispatchEvent(new MouseEvent('mousedown', {
            bubbles: true, cancelable: true, button: 0, view: window,
          }));
      }

      for (let attempt = 0; attempt < 20; attempt++) {
        await wait(25);
        if (!selector.isConnected || !isVisible(selector)) return;
        const dropdown = findDropdown(input);
        const option = dropdown && [...dropdown.querySelectorAll('.ant-select-item-option')]
          .find((item) => {
            const name = (item.getAttribute('title') || item.textContent || '')
              .trim().toLowerCase();
            return name === next && isVisible(item) &&
              !item.classList.contains('ant-select-item-option-disabled');
          });
        if (!option) continue;
        option.click();
        return;
      }
      console.warn('[CVAT] Không tìm thấy lựa chọn Circle/Square.');
    } catch (error) {
      console.error('[CVAT] Lỗi chuyển Circle/Square:', error);
    } finally {
      if (input.isConnected) input.blur();
      if (previousFocus?.isConnected && previousFocus !== document.body) {
        previousFocus.focus({ preventScroll: true });
      }
      switchingBrushForm = false;
    }
  }

  async function activateRectangleDrawing(control) {
    const active = control.classList.contains('cvat-active-canvas-control');
    if (!active) {
      control.click();
      for (let i = 0; i < 30; i++) {
        await wait(50);
        const draw = document.querySelector('.cvat-draw-rectangle-shape-button');
        if (isVisible(draw)) { draw.click(); return; }
      }
      console.warn('[CVAT] Không mở được bảng Draw rectangle.');
    } else control.click();
  }

  function handleTabLock(event) {
    if (event.type !== 'keydown' || keyName(event) !== 'Tab' || isEditing(event.target) ||
      !document.querySelector('.cvat-standard-workspace .cvat-objects-sidebar') ||
      [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], .ant-modal')].some(isVisible)
    ) return false;

    let sequences;
    try {
      const settings = JSON.parse(localStorage.getItem('clientSettings'));
      sequences = settings?.shortcuts?.keyMap?.SWITCH_LOCK?.sequences;
    } catch {
      // Dùng phím mặc định khi CVAT chưa lưu cấu hình hợp lệ.
    }
    const useNativeTab = Array.isArray(sequences) && sequences.includes('tab');
    if (Array.isArray(sequences) && !useNativeTab && !sequences.includes('l')) return false;

    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) {
      const keyCode = useNativeTab ? 9 : 76;
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: useNativeTab ? 'Tab' : 'l',
        code: useNativeTab ? 'Tab' : 'KeyL',
        keyCode,
        which: keyCode,
        bubbles: true,
        cancelable: true,
      }));
    }
    return true;
  }

  function handleLabelShortcut(event) {
    if (event.isComposing || event.target === document) return;

    if (document.getElementById('cvat-shortcut-settings') || handleTabLock(event)) return;
    const key = keyName(event);
    const frameAction = key && ['clean-frame', 'fit-heads', 'toggle-fit'].find(id => maskSettings[id] === key);
    if (frameAction) {
      if (isEditing(event.target) || !document.querySelector('.cvat-objects-sidebar, #cvat_canvas_wrapper') ||
          [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], .ant-modal')].some(isVisible)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.type !== 'keydown' || event.repeat) return;
      if (frameAction === 'clean-frame') void cleanCurrentFrameMasks();
      else if (frameAction === 'fit-heads') void fitCurrentFrameHeads();
      else {
        const fitHead = !antispillSettings.fitHead;
        saveAntispillSettings({ ...antispillSettings, fitHead });
        const checkbox = document.getElementById('cvat-auto-fit-head');
        if (checkbox) checkbox.checked = fitHead;
        showAntispillToast(fitHead ? 'Đã bật tự khớp đầu.' : 'Đã tắt tự khớp đầu.', 'info', 1800);
      }
      return;
    }
    const rectKey = maskSettings.rectangle;
    if (rectKey && rectKey === key) {
      if (isEditing(event.target)) return;
      const control = document.querySelector('.cvat-draw-rectangle-control:not(.cvat-disabled-canvas-control)');
      if (!control) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.type === 'keydown' && !event.repeat) void activateRectangleDrawing(control);
      return;
    }
    const toolbox = [...document.querySelectorAll('.cvat-brush-tools-toolbox')].find(isVisible);
    const action = toolbox && maskActions.find(([id]) => maskSettings[id] && maskSettings[id] === key);
    const inSize = event.target instanceof Element && event.target.closest('.cvat-brush-tools-brush-size');
    if (action && (!isEditing(event.target) || inSize)) {
      const [id] = action;
      const selector = id === 'form' ? findBrushFormSelector() : null;
      const button = toolbox.querySelector('.cvat-brush-tools-' + id);
      const available = id === 'form' ? selector :
        button && isVisible(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true';
      if (!available) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (!(event.type === 'keydown' && !event.repeat)) return;
      if (id === 'form') void toggleBrushForm(selector);
      else button.click();
      return;
    }

    if (isEditing(event.target) || !document.querySelector('.cvat-objects-sidebar')) return;
    const mapping = shortcuts.find(item => item.shortcut === key);
    if (!mapping) return;
    if (mapping.type === 'name') {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === 'keydown' && !event.repeat) void switchActiveObjectToLabel(mapping.value);
      return;
    }
    const labelNumber = mapping.value;

    if (event.type === 'keydown') event.preventDefault();

    const keyCode = 48 + Number(labelNumber);

    const changes = {
      key: labelNumber,
      code: `Digit${labelNumber}`,
      which: keyCode,
      keyCode,
      charCode: keyCode,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    };

    for (const [name, value] of Object.entries(changes)) {
      try {
        Object.defineProperty(event, name, {
          value,
          configurable: true,
        });
      } catch (error) {
        console.warn('[CVAT] Không đổi được thuộc tính phím:', name);
      }
    }
  }

  for (const type of ['keydown', 'keypress', 'keyup']) {
    window.addEventListener(type, handleLabelShortcut, true);
  }
})();
