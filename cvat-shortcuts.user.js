// ==UserScript==
// @name         CVAT - khóa zoom, Switch label nhanh, Edit mask và Tách biên
// @namespace    cvat-internal-shortcuts
// @version      2.3.0
// @description  Khóa zoom, đổi nhãn, Edit mask, chỉnh brush, Tab khóa đối tượng; Tách biên/Ghi đè mask REALTIME (Whitelist + nút trên thanh ngang); chặn chọn chữ/menu ngoài ô nhập, giữ Alt để copy; Cắt head theo person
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

  // Chỉ chạy trên hai server nội bộ và CVAT Online.
  if (![
    'http://10.43.2.147:8080',
    'http://10.43.2.12:8080',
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
  // MODULE CHỐNG TRÀN / GHI ĐÈ MASK (Whitelist + Bảo vệ % + Hoàn tác + API Hook)
  // =========================================================================
  const ANTISPILL_STORAGE_KEY = 'cvat-tools-antispill-settings-v1';
  const ANTISPILL_MAX_MASK_PIXELS = 40_000_000;
  const ANTISPILL_MODE_ORDER = ['clip_new', 'cut_others', 'off'];
  const ANTISPILL_MODE_META = {
    clip_new: { icon: '🛡', label: 'Tách biên (giữ mask cũ)', short: 'Giữ mask cũ', color: '#10b981' },
    cut_others: { icon: '✂', label: 'Ghi đè (giữ mask mới)', short: 'Giữ mask mới', color: '#f59e0b' },
    off: { icon: '○', label: 'Tắt', short: 'Tắt', color: '#94a3b8' },
  };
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
  ];
  const DEFAULT_ANTISPILL_SETTINGS = {
    mode: 'clip_new', // 'clip_new' | 'cut_others' | 'off'
    allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS],
    applySameLabel: false,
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
      return {
        fitHead: raw.fitHead === true,
        mode: ANTISPILL_MODE_ORDER.includes(raw.mode) ? raw.mode : DEFAULT_ANTISPILL_SETTINGS.mode,
        allowedPairs: Array.isArray(raw.allowedPairs)
          ? [...new Set([
              ...DEFAULT_ALLOWED_OVERLAP_PAIRS,
              ...raw.allowedPairs.filter((s) => typeof s === 'string' && s.includes('|')).map((s) => {
                const [x, y] = s.split('|');
                return normalizeLabelPair(x, y);
              }),
            ])]
          : [...DEFAULT_ALLOWED_OVERLAP_PAIRS],
        applySameLabel: typeof raw.applySameLabel === 'boolean' ? raw.applySameLabel : false,
        maxCutPercent: typeof raw.maxCutPercent === 'number' && Number.isFinite(raw.maxCutPercent)
          ? Math.max(5, Math.min(100, Math.round(raw.maxCutPercent)))
          : DEFAULT_ANTISPILL_SETTINGS.maxCutPercent,
      };
    } catch {
      return { ...DEFAULT_ANTISPILL_SETTINGS, allowedPairs: [...DEFAULT_ALLOWED_OVERLAP_PAIRS] };
    }
  }

  let antispillSettings = loadAntispillSettings();
  let lastCutUndo = null;
  let cachedJobId = null;
  let cachedTaskId = null;
  const cachedLabelNameById = new Map();
  const cachedJobShapes = new Map(); // shapeId -> shape
  let shapesLoadedForJob = null;
  let isProcessingInternalPatch = false;
  let antispillPopoverEl = null;
  let isFetchingAntispillData = false;
  let cachedReduxStore = null;
  let lastRealtimeAppliedSig = '';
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

  async function refreshCvatCanvasFromStore(store) {
    try {
      const rootState = store.getState();
      const job = rootState?.annotation?.job?.instance;
      const frame = rootState?.annotation?.player?.frame?.number;
      const ann = rootState?.annotation?.annotations;
      if (!job || !Number.isInteger(frame) || !ann) return false;
      const freshStates = await job.annotations.get(frame, false, ann.filters || []);
      let minZ = 0;
      let maxZ = 0;
      if (freshStates.length > 0) {
        const zList = freshStates.map((s) => (Number.isFinite(s.zOrder) ? s.zOrder : 0));
        minZ = Math.min(...zList);
        maxZ = Math.max(...zList);
      }
      let history;
      try { history = await job.actions.get(); } catch { history = ann.history; }
      store.dispatch({
        type: 'UPDATE_ANNOTATIONS_SUCCESS',
        payload: {
          states: freshStates,
          history,
          minZ,
          maxZ,
        },
      });
      return true;
    } catch (err) {
      console.warn('[CVAT Anti-Spill] Không thể làm mới canvas realtime:', err);
      return false;
    }
  }

  function stateToMaskShape(state) {
    return {
      id: state.serverID ?? state.clientID,
      clientID: state.clientID,
      serverID: state.serverID,
      label: state.label?.name || '',
      label_id: state.label?.id,
      frame: state.frame,
      type: state.shapeType,
      outside: state.outside,
      lock: state.lock,
      hidden: state.hidden,
      points: state.points,
    };
  }

  function snapshotMaskStates(states) {
    const map = new Map();
    for (const s of states) {
      if (s.shapeType !== 'mask' || s.outside) continue;
      const pts = s.points;
      if (!Array.isArray(pts) || pts.length < 5) continue;
      const sig = pts.join(',');
      map.set(s.clientID, sig);
    }
    return map;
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
    if (width <= 0 || height <= 0 || total > ANTISPILL_MAX_MASK_PIXELS) return null;
    const rle = pts.slice(0, -4);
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

  function processLiveObjectStates(targetState, allStates, mode, options = {}) {
    const target = decodeMaskFromPoints(targetState.points);
    if (!target) return { clippedPixels: 0, newPoints: null, cuts: [], skipped: [] };
    const targetLabel = targetState.label?.name || '';
    let clippedPixels = 0;
    let targetModified = false;
    const cuts = [];
    const skipped = [];

    for (const otherState of allStates) {
      if (otherState.clientID === targetState.clientID) continue;
      if (otherState.shapeType !== 'mask' || otherState.outside || otherState.hidden) continue;
      if (mode === 'cut_others' && otherState.lock) continue;
      const otherLabel = otherState.label?.name || '';
      const allowed = isMaskOverlapAllowed(targetLabel, otherLabel, Boolean(options.forceSameLabel));
      if (allowed && !isPersonVehiclePair(targetLabel, otherLabel)) continue;

      const other = decodeMaskFromPoints(otherState.points);
      if (!other || !maskBboxIntersects(target, other)) continue;
      if (shouldSkipAllowedOverlap(target, other, targetLabel, otherLabel)) continue;

      const x1 = Math.max(target.left, other.left);
      const y1 = Math.max(target.top, other.top);
      const x2 = Math.min(target.right, other.right);
      const y2 = Math.min(target.bottom, other.bottom);

      if (mode === 'clip_new') {
        for (let y = y1; y <= y2; y++) {
          const tRow = (y - target.top) * target.width;
          const oRow = (y - other.top) * other.width;
          for (let x = x1; x <= x2; x++) {
            const ti = tRow + (x - target.left);
            const oi = oRow + (x - other.left);
            if (target.data[ti] && other.data[oi]) {
              target.data[ti] = 0;
              clippedPixels += 1;
              targetModified = true;
            }
          }
        }
      } else if (mode === 'cut_others') {
        let origPx = 0;
        let cutPx = 0;
        for (let y = 0; y < other.height; y++) {
          const row = y * other.width;
          for (let x = 0; x < other.width; x++) if (other.data[row + x]) origPx += 1;
        }
        for (let y = y1; y <= y2; y++) {
          const tRow = (y - target.top) * target.width;
          const oRow = (y - other.top) * other.width;
          for (let x = x1; x <= x2; x++) {
            const ti = tRow + (x - target.left);
            const oi = oRow + (x - other.left);
            if (target.data[ti] && other.data[oi]) {
              other.data[oi] = 0;
              cutPx += 1;
            }
          }
        }
        if (cutPx === 0) continue;
        const pct = origPx > 0 ? (cutPx / origPx) * 100 : 100;
        if (cutPx >= origPx) {
          skipped.push({ id: otherState.clientID, label: otherLabel, reason: 'empty' });
          continue;
        }
        if (pct > antispillSettings.maxCutPercent) {
          skipped.push({ id: otherState.clientID, label: otherLabel, reason: 'threshold', pct });
          continue;
        }
        const nextPoints = encodeGridToCvatPoints(other.data, other.width, other.height, other.left, other.top);
        if (!nextPoints) {
          skipped.push({ id: otherState.clientID, label: otherLabel, reason: 'empty' });
          continue;
        }
        cuts.push({
          state: otherState,
          prevPoints: [...otherState.points],
          nextPoints,
          removedPixels: cutPx,
          label: otherLabel,
        });
      }
    }

    const newPoints = targetModified
      ? encodeGridToCvatPoints(target.data, target.width, target.height, target.left, target.top)
      : null;

    return { clippedPixels, newPoints, targetModified, cuts, skipped };
  }


  function fitHead(head, people) {
    if (head.lock || head.hidden || head.outside || head.shapeType !== 'mask' ||
        head.label?.name?.trim().toLowerCase() !== 'head') return null;
    const h = decodeMaskFromPoints(head.points);
    if (!h) return null;
    const size = countMaskPixels(h);
    let best = null, score = 0, second = 0;
    for (const person of people) {
      if (person.shapeType !== 'mask' || person.outside || person.hidden ||
          person.label?.name?.trim().toLowerCase() !== 'person') continue;
      const pts = person.points;
      if (!pts || pts.at(-4) > h.right || pts.at(-3) > h.bottom ||
          pts.at(-2) < h.left || pts.at(-1) < h.top) continue;
      const p = decodeMaskFromPoints(pts);
      if (!p) continue;
      const overlap = countOverlapPixels(h, p);
      if (overlap > score) {
        second = score;
        score = overlap;
        best = p;
      } else second = Math.max(second, overlap);
    }
    if (!best || score === size || score < size * 0.5 || second >= score * 0.9) return null;
    for (let i = 0; i < h.data.length; i++) {
      if (!h.data[i]) continue;
      const x = h.left + i % h.width - best.left;
      const y = h.top + Math.floor(i / h.width) - best.top;
      if (x < 0 || y < 0 || x >= best.width || y >= best.height ||
          !best.data[y * best.width + x]) h.data[i] = 0;
    }
    return encodeGridToCvatPoints(h.data, h.width, h.height, h.left, h.top);
  }

  async function applyRealtimeAfterMaskFinish(beforeSnap, finish = false, manual = false) {
    const fit = manual || (finish && antispillSettings.fitHead);
    if (realtimeTrimRunning) {
      if (manual) showAntispillToast('Đang xử lý mask, thử lại sau.', 'warn');
      return;
    }
    if (!fit && antispillSettings.mode === 'off') return;
    const store = findCvatReduxStore();
    if (!store) return showAntispillToast('Chưa kết nối được với CVAT.', 'warn');
    const frameAtStart = store.getState()?.annotation?.player?.frame?.number;
    const jobAtStart = store.getState()?.annotation?.job?.instance;
    const sameFrame = () => store.getState()?.annotation?.player?.frame?.number === frameAtStart &&
      store.getState()?.annotation?.job?.instance === jobAtStart;
    let fitted = 0;
    const undoItems = [];





    realtimeTrimRunning = true;
    try {
      // Poll briefly until CVAT commits the brush/polygon stroke into Redux states
      let changedStates = [];
      let allStates = [];
      for (let attempt = 0; attempt < 15; attempt++) {
        if (manual) {
          allStates = store.getState()?.annotation?.annotations?.states || [];
          changedStates = allStates;
          break;
        }
        await wait(120);
        if (!sameFrame()) return;
        allStates = store.getState()?.annotation?.annotations?.states || [];
        const nowSnap = snapshotMaskStates(allStates);
        changedStates = [];
        for (const s of allStates) {
          if (s.shapeType !== 'mask' || s.outside) continue;
          const prevSig = beforeSnap.get(s.clientID);
          const curSig = nowSnap.get(s.clientID);
          if (curSig && curSig !== prevSig) {
            changedStates.push(s);
          }
        }
        if (changedStates.length > 0) break;
      }

      if (!manual && changedStates.length === 0) return;

      const mode = manual ? 'off' : antispillSettings.mode;

      let totalClipped = 0;
      let totalCut = 0;
      let cutCount = 0;
      let skippedCount = 0;
      let mutatedAny = false;

      for (const targetState of changedStates) {
        if (!sameFrame()) return;
        if (targetState.lock || targetState.hidden || targetState.outside) continue;
        const fittedPoints = fit && fitHead(targetState, allStates);
        if (fittedPoints) {
          const prevPoints = [...targetState.points];
          targetState.points = fittedPoints;
          try { await targetState.save(); }
          catch (err) { targetState.points = prevPoints; throw err; }
          undoItems.push({ clientID: targetState.clientID, serverID: targetState.serverID, prevPoints });
          lastCutUndo = { kind: 'live', frame: frameAtStart, items: undoItems, job: jobAtStart };
          fitted++;
          mutatedAny = true;
        }
        if (mode === 'off') continue;
        const result = processLiveObjectStates(targetState, allStates, mode);
        if (mode === 'clip_new' && result.targetModified) {
          if (!result.newPoints) {
            showAntispillToast(`🛡 Trùng hoàn toàn (${result.clippedPixels.toLocaleString()} px)`, 'warn', 2600);
            continue;
          }
          undoItems.push({
            clientID: targetState.clientID,
            serverID: targetState.serverID,
            prevPoints: [...targetState.points],
          });
          targetState.points = result.newPoints;
          await targetState.save();
          totalClipped += result.clippedPixels;
          mutatedAny = true;
          lastRealtimeAppliedSig = `${targetState.clientID}:${result.newPoints.length}`;
        } else if (mode === 'cut_others') {
          for (const c of result.cuts) {
            undoItems.push({
              clientID: c.state.clientID,
              serverID: c.state.serverID,
              prevPoints: c.prevPoints,
            });
            c.state.points = c.nextPoints;
            await c.state.save();
            totalCut += c.removedPixels;
            cutCount += 1;
            mutatedAny = true;
          }
          skippedCount += result.skipped.length;
        }
      }

      if (mutatedAny) {
        if (undoItems.length > 0) {
          const frame = store.getState()?.annotation?.player?.frame?.number;
          lastCutUndo = { kind: 'live', frame, items: undoItems };
        }
        if (!sameFrame()) return;
        lastCutUndo = { kind: 'live', frame: frameAtStart, job: jobAtStart,
          items: [...new Map([...undoItems].reverse().map(item => [item.clientID, item])).values()] };
        await refreshCvatCanvasFromStore(store);
        if (fitted) showAntispillToast(`Đã cắt ${fitted} mask head theo person.`, 'success');
        else if (totalClipped > 0) {
          showAntispillToast(`🛡 Tách biên: ${totalClipped.toLocaleString()} px`, 'success', 2400);
        } else if (cutCount > 0) {
          showAntispillToast(`✂ Cắt đè: ${totalCut.toLocaleString()} px (${cutCount} mask)`, 'warn', 2800);
        }
      } else if (manual) {
        showAntispillToast('Không có đầu cần cắt hoặc chưa ghép được người rõ ràng.', 'info');
      } else if (skippedCount > 0) {
        showAntispillToast(`⚠ Bỏ qua ${skippedCount} mask (vượt ${antispillSettings.maxCutPercent}%)`, 'warn', 2600);
      }
    } catch (err) {
      if (fit) showAntispillToast('Lỗi khi cắt đầu: ' + err.message, 'warn');
      console.warn('[CVAT Anti-Spill] Lỗi xử lý realtime:', err);
    } finally {
      realtimeTrimRunning = false;
    }
  }

  let watchedReduxStore = null;

  function installReduxMaskFinishWatcher() {
    const store = findCvatReduxStore();
    if (!store || watchedReduxStore === store) return;
    watchedReduxStore = store;
    let prevFrame = store.getState()?.annotation?.player?.frame?.number;
    let prevSnap = snapshotMaskStates(store.getState()?.annotation?.annotations?.states || []);

    store.subscribe(() => {
      const state = store.getState();
      const frame = state?.annotation?.player?.frame?.number;
      const allStates = state?.annotation?.annotations?.states || [];
      if (frame !== prevFrame) {
        prevFrame = frame;
        prevSnap = snapshotMaskStates(allStates);
        return;
      }
      if (realtimeTrimRunning || antispillSettings.mode === 'off') {
        prevSnap = snapshotMaskStates(allStates);
        return;
      }
      const nextSnap = snapshotMaskStates(allStates);
      const changed = allStates.some(st => !st.hidden && nextSnap.has(st.clientID) &&
        nextSnap.get(st.clientID) !== prevSnap.get(st.clientID));








      if (changed) {
        const snapBefore = prevSnap;
        prevSnap = nextSnap;
        void applyRealtimeAfterMaskFinish(snapBefore);
      }
    });
  }

  // Listen for CVAT mask finish button (✓) in capture phase
  document.addEventListener('click', (event) => {
    if (antispillSettings.mode === 'off' && !antispillSettings.fitHead) return;
    if (!(event.target instanceof Element)) return;
    const finishBtn = event.target.closest('.cvat-brush-tools-finish');
    if (!finishBtn) return;
    const store = findCvatReduxStore();
    if (!store) return;
    const beforeSnap = snapshotMaskStates(store.getState()?.annotation?.annotations?.states || []);
    void applyRealtimeAfterMaskFinish(beforeSnap, true);
  }, true);

  window.addEventListener('keydown', (event) => {
    if (antispillSettings.mode === 'off' && !antispillSettings.fitHead || event.repeat) return;
    if (isEditing(event.target)) return;
    if (event.code !== 'KeyN' && event.key?.toLowerCase() !== 'n') return;
    const toolbox = [...document.querySelectorAll('.cvat-brush-tools-toolbox')].find(isVisible);
    if (!toolbox) return;
    const store = findCvatReduxStore();
    if (!store) return;
    const beforeSnap = snapshotMaskStates(store.getState()?.annotation?.annotations?.states || []);
    void applyRealtimeAfterMaskFinish(beforeSnap, true);
  }, true);

  function saveAntispillSettings(next) {
    antispillSettings = next;
    try {
      localStorage.setItem(ANTISPILL_STORAGE_KEY, JSON.stringify(next));
    } catch { /* optional */ }
    updateAntispillHeaderButton();
  }

  function parseCvatRouteIds() {
    const m = location.pathname.match(/\/tasks\/(\d+)\/jobs\/(\d+)/);
    if (m) return { taskId: Number(m[1]), jobId: Number(m[2]) };
    const jm = location.pathname.match(/\/jobs\/(\d+)/);
    if (jm) return { taskId: cachedTaskId, jobId: Number(jm[1]) };
    return { taskId: null, jobId: null };
  }

  function matchAnnotationsPatchUrl(url) {
    const s = String(url || '');
    const jobMatch = s.match(/\/api\/jobs\/(\d+)\/annotations(?:\?|$)/);
    if (!jobMatch) return null;
    const actionMatch = s.match(/[?&]action=(create|update)\b/);
    if (!actionMatch) return null;
    return { jobId: Number(jobMatch[1]), action: actionMatch[1] };
  }

  function matchAnnotationsGetUrl(url) {
    const s = String(url || '');
    const m = s.match(/\/api\/jobs\/(\d+)\/annotations(?:\?|$)/);
    return m ? Number(m[1]) : null;
  }

  function extractJsonPayloadFromXhr(xhr) {
    try {
      if (xhr.responseType === 'json') return xhr.response;
      if (xhr.responseType === '' || xhr.responseType === 'text') {
        const text = typeof xhr.responseText === 'string' ? xhr.responseText : '';
        return text ? JSON.parse(text) : null;
      }
    } catch { /* ignore */ }
    return null;
  }

  function getCookieValue(name) {
    const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : '';
  }

  function getActiveFrameNumber() {
    const input =
      document.querySelector('.cvat-player-frame-selector input') ||
      document.querySelector('input[aria-label*="frame" i]') ||
      document.querySelector('.cvat-player-filename-wrapper input');
    if (input) {
      const val = parseInt(input.value, 10);
      if (Number.isInteger(val) && val >= 0) return val;
    }
    return null;
  }

  function getCachedLabelName(labelId) {
    return cachedLabelNameById.get(Number(labelId)) || `label_${labelId}`;
  }

  const PERSON_LABELS = new Set(['person', 'head']);
  const VEHICLE_LABELS = new Set(['car', 'bus', 'truck', 'van', 'vehicle']);
  const PERSON_IN_VEHICLE_MIN_RATIO = 0.25;

  function isPersonVehiclePair(labelA, labelB) {
    const a = String(labelA || '').trim().toLowerCase();
    const b = String(labelB || '').trim().toLowerCase();
    return (PERSON_LABELS.has(a) && VEHICLE_LABELS.has(b)) || (PERSON_LABELS.has(b) && VEHICLE_LABELS.has(a));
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

  function shouldSkipAllowedOverlap(target, other, targetLabel, otherLabel) {
    if (!isMaskOverlapAllowed(targetLabel, otherLabel)) return false;
    if (!isPersonVehiclePair(targetLabel, otherLabel)) return true;
    const personMask = PERSON_LABELS.has(String(targetLabel || '').trim().toLowerCase()) ? target : other;
    const personPx = countMaskPixels(personMask);
    if (personPx === 0) return true;
    const overlapPx = countOverlapPixels(target, other);
    return (overlapPx / personPx) >= PERSON_IN_VEHICLE_MIN_RATIO;
  }

  function isMaskOverlapAllowed(labelA, labelB, forceSameLabel = false) {
    const a = String(labelA || '').trim().toLowerCase();
    const b = String(labelB || '').trim().toLowerCase();
    if (a === b && !forceSameLabel && !antispillSettings.applySameLabel) return true;
    return antispillSettings.allowedPairs.includes(normalizeLabelPair(a, b));
  }

  function isCvatMaskShape(shape) {
    return Boolean(
      shape &&
      shape.type === 'mask' &&
      !shape.outside &&
      Array.isArray(shape.points) &&
      shape.points.length >= 5,
    );
  }

  function decodeCvatMaskShape(shape) {
    if (!isCvatMaskShape(shape)) return null;
    const pts = shape.points;
    const left = Math.round(pts[pts.length - 4]);
    const top = Math.round(pts[pts.length - 3]);
    const right = Math.round(pts[pts.length - 2]);
    const bottom = Math.round(pts[pts.length - 1]);
    const width = right - left + 1;
    const height = bottom - top + 1;
    const total = width * height;
    if (width <= 0 || height <= 0 || total > ANTISPILL_MAX_MASK_PIXELS) return null;

    const rle = pts.slice(0, -4);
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

  function maskBboxIntersects(a, b) {
    return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
  }

  function processCvatMaskOverlap(targetShape, otherShapes, mode) {
    const target = decodeCvatMaskShape(targetShape);
    if (!target) return { clippedPixels: 0, newPoints: null, targetModified: false, cuts: [], skipped: [] };

    const targetLabel = getCachedLabelName(targetShape.label_id);
    let clippedPixels = 0;
    let targetModified = false;
    const cuts = [];
    const skipped = [];

    for (let i = 0; i < otherShapes.length; i++) {
      const otherShape = otherShapes[i];
      if (!isCvatMaskShape(otherShape)) continue;
      if (Number(otherShape.frame) !== Number(targetShape.frame)) continue;
      if (targetShape.id != null && otherShape.id === targetShape.id) continue;
      const otherLabel = getCachedLabelName(otherShape.label_id);
      if (isMaskOverlapAllowed(targetLabel, otherLabel) && !isPersonVehiclePair(targetLabel, otherLabel)) continue;

      const other = decodeCvatMaskShape(otherShape);
      if (!other || !maskBboxIntersects(target, other)) continue;
      if (shouldSkipAllowedOverlap(target, other, targetLabel, otherLabel)) continue;

      const x1 = Math.max(target.left, other.left);
      const y1 = Math.max(target.top, other.top);
      const x2 = Math.min(target.right, other.right);
      const y2 = Math.min(target.bottom, other.bottom);

      if (mode === 'clip_new') {
        for (let y = y1; y <= y2; y++) {
          const tRow = (y - target.top) * target.width;
          const oRow = (y - other.top) * other.width;
          for (let x = x1; x <= x2; x++) {
            const ti = tRow + (x - target.left);
            const oi = oRow + (x - other.left);
            if (target.data[ti] && other.data[oi]) {
              target.data[ti] = 0;
              clippedPixels += 1;
              targetModified = true;
            }
          }
        }
      } else if (mode === 'cut_others') {
        let origPx = 0;
        let cutPx = 0;
        for (let y = 0; y < other.height; y++) {
          const row = y * other.width;
          for (let x = 0; x < other.width; x++) {
            if (other.data[row + x]) origPx += 1;
          }
        }
        for (let y = y1; y <= y2; y++) {
          const tRow = (y - target.top) * target.width;
          const oRow = (y - other.top) * other.width;
          for (let x = x1; x <= x2; x++) {
            const ti = tRow + (x - target.left);
            const oi = oRow + (x - other.left);
            if (target.data[ti] && other.data[oi]) {
              other.data[oi] = 0;
              cutPx += 1;
            }
          }
        }
        if (cutPx === 0) continue;
        const pct = origPx > 0 ? (cutPx / origPx) * 100 : 100;
        if (cutPx >= origPx) {
          skipped.push({ id: otherShape.id, label: otherLabel, reason: 'empty' });
          continue;
        }
        if (pct > antispillSettings.maxCutPercent) {
          skipped.push({ id: otherShape.id, label: otherLabel, reason: 'threshold', pct });
          continue;
        }
        const nextPoints = encodeGridToCvatPoints(other.data, other.width, other.height, other.left, other.top);
        if (!nextPoints) {
          skipped.push({ id: otherShape.id, label: otherLabel, reason: 'empty' });
          continue;
        }
        cuts.push({
          original: { ...otherShape, points: [...otherShape.points] },
          updated: { ...otherShape, points: nextPoints },
          removedPixels: cutPx,
          label: otherLabel,
        });
      }
    }

    const newPoints = targetModified
      ? encodeGridToCvatPoints(target.data, target.width, target.height, target.left, target.top)
      : null;

    return { clippedPixels, newPoints, targetModified, cuts, skipped };
  }

  function showAntispillToast(text, tone = 'info', duration = 3800) {
    let wrap = document.getElementById('cvat-antispill-toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.id = 'cvat-antispill-toast-wrap';
      wrap.style.cssText = 'position:fixed;bottom:18px;right:18px;z-index:2147483646;display:flex;flex-direction:column;gap:6px;pointer-events:none;font:12.5px "Segoe UI",system-ui,sans-serif;';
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

  function ingestCvatLabels(data) {
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.results) ? data.results : []);
    for (const lbl of list) {
      if (lbl && Number.isInteger(lbl.id) && typeof lbl.name === 'string') {
        cachedLabelNameById.set(lbl.id, lbl.name);
      }
    }
  }

  function ingestCvatAnnotations(jobId, data) {
    if (!data || !Array.isArray(data.shapes)) return;
    if (jobId !== cachedJobId) {
      cachedJobId = jobId;
      cachedJobShapes.clear();
    }
    for (const shape of data.shapes) {
      if (shape && Number.isInteger(shape.id)) {
        cachedJobShapes.set(shape.id, shape);
      }
    }
    shapesLoadedForJob = jobId;
  }

  const origNativeFetch = window.fetch.bind(window);

  async function ensureAntispillData(jobId, taskId, force = false) {
    if (isFetchingAntispillData) return;
    isFetchingAntispillData = true;
    try {
      const headers = { Accept: 'application/vnd.cvat+json, application/json' };
      let resolvedTaskId = taskId;
      if (!resolvedTaskId && jobId) {
        try {
          const jr = await origNativeFetch(`/api/jobs/${jobId}`, { credentials: 'same-origin', headers });
          if (jr.ok) {
            const jdata = await jr.json();
            if (Number.isInteger(jdata?.task_id)) {
              resolvedTaskId = jdata.task_id;
              cachedTaskId = resolvedTaskId;
            }
          }
        } catch { /* ignore */ }
      }
      if ((force || cachedLabelNameById.size === 0) && resolvedTaskId) {
        try {
          const res = await origNativeFetch(`/api/labels?task_id=${resolvedTaskId}&page_size=1000`, { credentials: 'same-origin', headers });
          if (res.ok) ingestCvatLabels(await res.json());
        } catch { /* ignore */ }
      }
      if ((force || shapesLoadedForJob !== jobId) && jobId) {
        try {
          const res = await origNativeFetch(`/api/jobs/${jobId}/annotations`, { credentials: 'same-origin', headers });
          if (res.ok) ingestCvatAnnotations(jobId, await res.json());
        } catch { /* ignore */ }
      }
    } finally {
      isFetchingAntispillData = false;
    }
  }

  async function patchCvatJobShapes(jobId, shapes, action = 'update') {
    if (!jobId || !shapes.length) return null;
    isProcessingInternalPatch = true;
    try {
      const csrf = getCookieValue('csrftoken');
      const res = await origNativeFetch(`/api/jobs/${jobId}/annotations?action=${action}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/vnd.cvat+json, application/json',
          ...(csrf ? { 'X-CSRFToken': csrf } : {}),
        },
        body: JSON.stringify({ shapes, tracks: [], tags: [] }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (Array.isArray(json?.shapes)) {
        for (const s of json.shapes) {
          if (Number.isInteger(s.id)) cachedJobShapes.set(s.id, s);
        }
      }
      return json;
    } finally {
      isProcessingInternalPatch = false;
    }
  }

  function transformOutgoingCvatAnnotations(jobId, bodyObj) {
    if (antispillSettings.mode === 'off' || !bodyObj || !Array.isArray(bodyObj.shapes) || bodyObj.shapes.length === 0) {
      return { modified: false, bodyObj };
    }
    const mode = antispillSettings.mode;
    const hasMaskInBatch = bodyObj.shapes.some(isCvatMaskShape);
    if (!hasMaskInBatch) return { modified: false, bodyObj };

    if (cachedJobShapes.size === 0) {
      console.warn('[CVAT Mask] Chưa có cache shapes của Job #' + jobId + '; đang tải nền.');
      showAntispillToast('⚠ Đang tải cache mask…', 'warn', 2600);
      void ensureAntispillData(jobId, cachedTaskId);
      return { modified: false, bodyObj };
    }

    const allOtherShapes = [...cachedJobShapes.values()];
    let totalClipped = 0;
    let bodyModified = false;
    const pendingCuts = [];
    const totalSkipped = [];

    for (let i = 0; i < bodyObj.shapes.length; i++) {
      const shape = bodyObj.shapes[i];
      if (!isCvatMaskShape(shape)) continue;
      // Compare against both server-cached masks and earlier masks in the same save batch
      const result = processCvatMaskOverlap(shape, allOtherShapes, mode);
      if (mode === 'clip_new' && result.targetModified && result.newPoints) {
        bodyObj.shapes[i] = { ...shape, points: result.newPoints };
        totalClipped += result.clippedPixels;
        bodyModified = true;
      } else if (mode === 'cut_others') {
        if (result.cuts.length > 0) pendingCuts.push(...result.cuts);
        if (result.skipped.length > 0) totalSkipped.push(...result.skipped);
      }
      allOtherShapes.push(bodyObj.shapes[i]);
    }

    console.info('[CVAT Anti-Spill]', { jobId, mode, cachedShapes: cachedJobShapes.size, labels: cachedLabelNameById.size, totalClipped, cuts: pendingCuts.length, skipped: totalSkipped.length });

    if (totalClipped > 0) {
      showAntispillToast(`🛡 Tách biên: ${totalClipped.toLocaleString()} px`, 'success', 2600);
    }
    if (pendingCuts.length > 0) {
      const dedup = new Map();
      for (const c of pendingCuts) dedup.set(c.updated.id, c);
      const uniqueCuts = [...dedup.values()];
      setTimeout(async () => {
        try {
          lastCutUndo = { jobId, shapes: uniqueCuts.map((c) => c.original) };
          await patchCvatJobShapes(jobId, uniqueCuts.map((c) => c.updated), 'update');
          const totalPx = uniqueCuts.reduce((s, c) => s + c.removedPixels, 0);
          showAntispillToast(
            `✂ Cắt đè: ${totalPx.toLocaleString()} px (${uniqueCuts.length} mask) · F5 để làm mới`,
            'warn',
            3500,
          );
        } catch (err) {
          showAntispillToast(`Lỗi cắt mask: ${err.message}`, 'warn');
        }
      }, 150);
    } else if (totalSkipped.length > 0) {
      showAntispillToast(`⚠ Bỏ qua ${totalSkipped.length} mask (vượt ${antispillSettings.maxCutPercent}%)`, 'warn');
    }

    return { modified: bodyModified, bodyObj };
  }

  function findSuspectPersonVehiclePairs(maskStates) {
    const suspectClientIds = new Set();
    let suspectPairCount = 0;
    const decoded = maskStates.map((st) => ({
      st,
      label: st.label?.name || '',
      mask: decodeMaskFromPoints(st.points),
    }));
    for (let i = 0; i < decoded.length; i++) {
      const a = decoded[i];
      if (!a.mask) continue;
      for (let j = i + 1; j < decoded.length; j++) {
        const b = decoded[j];
        if (!b.mask || !isPersonVehiclePair(a.label, b.label)) continue;
        if (!maskBboxIntersects(a.mask, b.mask)) continue;
        const overlapPx = countOverlapPixels(a.mask, b.mask);
        if (overlapPx <= 0) continue;
        const personMask = PERSON_LABELS.has(a.label.trim().toLowerCase()) ? a.mask : b.mask;
        const personPx = countMaskPixels(personMask);
        if (personPx > 0 && (overlapPx / personPx) < 0.85) {
          suspectClientIds.add(a.st.clientID);
          suspectClientIds.add(b.st.clientID);
          suspectPairCount++;
        }
      }
    }
    return { suspectClientIds, suspectPairCount };
  }

  const BACKGROUND_LABELS = new Set([
    'ground', 'road', 'sidewalk', 'sky', 'building', 'structure',
    'vegetation', 'terrain', 'wall', 'fence', 'background',
  ]);

  function getMaskKeepPriority(labelName) {
    const l = String(labelName || '').trim().toLowerCase();
    return BACKGROUND_LABELS.has(l) ? 1 : 0; // 0 = foreground (keep), 1 = background (cut)
  }

  async function cleanCurrentFrameMasks() {
    // Prefer instant ZERO-F5 live Redux editing when available!
    const store = findCvatReduxStore();
    if (store) {
      const rootState = store.getState();
      const allStates = rootState?.annotation?.annotations?.states || [];
      const frameNum = rootState?.annotation?.player?.frame?.number;
      const maskStates = allStates.filter((s) => s.shapeType === 'mask' && !s.outside && !s.hidden);
      if (maskStates.length < 2) {
        showAntispillToast(`Frame ${frameNum ?? '?'} có ít hơn 2 mask hiển thị.`, 'info');
        return;
      }
      const sorted = [...maskStates].sort((a, b) => {
        const la = a.lock ? 0 : 1;
        const lb = b.lock ? 0 : 1;
        if (la !== lb) return la - lb;
        const pa = getMaskKeepPriority(a.label?.name);
        const pb = getMaskKeepPriority(b.label?.name);
        if (pa !== pb) return pa - pb;
        const sa = a.serverID != null ? 0 : 1;
        const sb = b.serverID != null ? 0 : 1;
        if (sa !== sb) return sa - sb;
        return Number(a.clientID || 0) - Number(b.clientID || 0);
      });
      const updatedMap = new Map();
      const originalsMap = new Map();
      let totalRemoved = 0;

      for (let i = 0; i < sorted.length; i++) {
        const small = sorted[i];
        const others = sorted.slice(i + 1);
        const res = processLiveObjectStates(small, others, 'cut_others', { forceSameLabel: true });
        for (const c of res.cuts) {
          if (!originalsMap.has(c.state.clientID)) {
            originalsMap.set(c.state.clientID, {
              clientID: c.state.clientID,
              serverID: c.state.serverID,
              prevPoints: c.prevPoints,
            });
          }
          c.state.points = c.nextPoints;
          updatedMap.set(c.state.clientID, c.state);
          totalRemoved += c.removedPixels;
        }
      }

      const { suspectClientIds, suspectPairCount } = findSuspectPersonVehiclePairs(maskStates);

      if (updatedMap.size === 0 && suspectClientIds.size === 0) {
        showAntispillToast(`Frame ${frameNum ?? '?'} không có cặp mask nào vi phạm.`, 'success');
        return;
      }

      try {
        if (updatedMap.size > 0) {
          lastCutUndo = { kind: 'live', frame: frameNum, items: [...originalsMap.values()] };
          for (const st of updatedMap.values()) {
            await st.save();
          }
        }
        if (suspectClientIds.size > 0) {
          for (const st of allStates) {
            if (!suspectClientIds.has(st.clientID) && !st.hidden) {
              st.hidden = true;
              await st.save();
            }
          }
        }
        await refreshCvatCanvasFromStore(store);
        if (suspectClientIds.size > 0) {
          const cutPart = updatedMap.size > 0 ? `✓ Khử ${totalRemoved.toLocaleString()} px · ` : '';
          showAntispillToast(`${cutPart}⚠ ${suspectPairCount} cặp người-xe cần kiểm tra`, 'warn', 4000);
        } else {
          showAntispillToast(`✓ Khử trùng: ${totalRemoved.toLocaleString()} px (${updatedMap.size} mask)`, 'success', 2600);
        }
        return;
      } catch (err) {
        console.warn('[CVAT Anti-Spill] Live clean failed, fallback to API:', err);
      }
    }

    // Fallback: API mode when Redux store is unavailable
    const { taskId, jobId } = parseCvatRouteIds();
    if (!jobId) {
      showAntispillToast('Hãy mở một Job CVAT trước.', 'warn');
      return;
    }
    const frameNum = getActiveFrameNumber();
    if (frameNum === null) {
      showAntispillToast('Không xác định được số frame hiện tại.', 'warn');
      return;
    }
    showAntispillToast(`Đang quét mask trên Frame ${frameNum}…`, 'info', 2000);
    await ensureAntispillData(jobId, taskId);
    const frameMasks = [...cachedJobShapes.values()].filter(
      (s) => isCvatMaskShape(s) && Number(s.frame) === frameNum,
    );
    if (frameMasks.length < 2) {
      showAntispillToast(`Frame ${frameNum} có ít hơn 2 mask.`, 'info');
      return;
    }
    const sorted = [...frameMasks].sort((a, b) => {
      const da = decodeCvatMaskShape(a);
      const db = decodeCvatMaskShape(b);
      return ((da ? da.width * da.height : 0) - (db ? db.width * db.height : 0));
    });
    const updates = new Map();
    const originals = new Map();
    let totalRemoved = 0;
    for (let i = 0; i < sorted.length; i++) {
      const small = sorted[i];
      const others = sorted.slice(i + 1).map((s) => updates.get(s.id) || s);
      const res = processCvatMaskOverlap(small, others, 'cut_others');
      for (const c of res.cuts) {
        if (!originals.has(c.original.id)) originals.set(c.original.id, c.original);
        updates.set(c.updated.id, c.updated);
        totalRemoved += c.removedPixels;
      }
    }
    if (updates.size === 0) {
      showAntispillToast(`Frame ${frameNum} không có cặp mask nào vi phạm quy tắc chồng lấn.`, 'success');
      return;
    }
    try {
      lastCutUndo = { kind: 'api', jobId, shapes: [...originals.values()] };
      await patchCvatJobShapes(jobId, [...updates.values()], 'update');
      showAntispillToast(`✓ Khử trùng: ${totalRemoved.toLocaleString()} px (${updates.size} mask) · F5 để vẽ lại`, 'success', 3500);
    } catch (err) {
      showAntispillToast(`Lỗi lưu khử đè: ${err.message}`, 'warn');
    }
  }

  async function undoLastAntispillCut() {
    if (!lastCutUndo) {
      showAntispillToast('Không có lần cắt nào để hoàn tác.', 'info');
      return;
    }
    if (lastCutUndo.kind === 'live' && Array.isArray(lastCutUndo.items) && lastCutUndo.items.length > 0) {
      const store = findCvatReduxStore();
      if (!store) return;
        if (lastCutUndo.frame !== store.getState()?.annotation?.player?.frame?.number ||
            (lastCutUndo.job && lastCutUndo.job !== store.getState()?.annotation?.job?.instance))
          return showAntispillToast('Hãy quay lại đúng frame để hoàn tác.', 'warn');
      if (store) {
        try {
          const allStates = store.getState()?.annotation?.annotations?.states || [];
          const byClient = new Map(allStates.map((s) => [s.clientID, s]));
          let restored = 0;
          for (const item of lastCutUndo.items) {
            const st = byClient.get(item.clientID);
            if (!st) continue;
            st.points = item.prevPoints;
            await st.save();
            restored += 1;
          }
          lastCutUndo = null;
          await refreshCvatCanvasFromStore(store);
          showAntispillToast(`↩ Đã hoàn tác ${restored} mask`, 'success', 2400);
          return;
        } catch (err) {
          showAntispillToast(`Lỗi hoàn tác live: ${err.message}`, 'warn');
          return;
        }
      }
    }
    if (!lastCutUndo.shapes?.length) {
      showAntispillToast('Không có lần cắt nào để hoàn tác.', 'info');
      return;
    }
    try {
      await patchCvatJobShapes(lastCutUndo.jobId, lastCutUndo.shapes, 'update');
      const count = lastCutUndo.shapes.length;
      lastCutUndo = null;
      showAntispillToast(`↩ Đã hoàn tác ${count} mask · F5 để làm mới`, 'success', 3200);
    } catch (err) {
      showAntispillToast(`Lỗi hoàn tác: ${err.message}`, 'warn');
    }
  }

  // Hook BOTH fetch AND XMLHttpRequest (axios/CVAT 2.x) right at document-start
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input?.url || '');
    const method = (init?.method || input?.method || 'GET').toUpperCase();
    const patchInfo = !isProcessingInternalPatch && method === 'PATCH' ? matchAnnotationsPatchUrl(url) : null;
    if (patchInfo && typeof init?.body === 'string') {
      try {
        const bodyObj = JSON.parse(init.body);
        const { modified, bodyObj: nextBody } = transformOutgoingCvatAnnotations(patchInfo.jobId, bodyObj);
        if (modified) init = { ...init, body: JSON.stringify(nextBody) };
      } catch { /* pass through */ }
    }
    const res = await origNativeFetch(input, init);
    try {
      if (res.ok && method === 'GET') {
        if (/\/api\/labels(?:\?|$)/.test(url)) {
          res.clone().json().then(ingestCvatLabels).catch(() => {});
        } else if (/\/api\/tasks\/(\d+)(?:\?|$)/.test(url)) {
          res.clone().json().then((d) => { if (d?.labels) ingestCvatLabels(d.labels); }).catch(() => {});
        } else {
          const getJobId = matchAnnotationsGetUrl(url);
          if (getJobId) res.clone().json().then((d) => ingestCvatAnnotations(getJobId, d)).catch(() => {});
        }
      } else if (res.ok && method === 'PATCH' && /\/api\/jobs\/(\d+)\/annotations/.test(url)) {
        res.clone().json().then((d) => {
          if (Array.isArray(d?.shapes)) {
            for (const s of d.shapes) if (Number.isInteger(s.id)) cachedJobShapes.set(s.id, s);
          }
        }).catch(() => {});
      }
    } catch { /* ignore */ }
    return res;
  };

  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__cvatAsMethod = String(method || 'GET').toUpperCase();
    this.__cvatAsUrl = String(url || '');
    return origXhrOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const method = this.__cvatAsMethod;
    const url = this.__cvatAsUrl || '';
    let nextBody = body;
    if (!isProcessingInternalPatch && method === 'PATCH' && typeof body === 'string') {
      const patchInfo = matchAnnotationsPatchUrl(url);
      if (patchInfo) {
        try {
          const bodyObj = JSON.parse(body);
          const result = transformOutgoingCvatAnnotations(patchInfo.jobId, bodyObj);
          if (result.modified) nextBody = JSON.stringify(result.bodyObj);
        } catch { /* pass through */ }
      }
    }
    this.addEventListener('load', function () {
      if (this.status < 200 || this.status >= 300) return;
      const isLabels = method === 'GET' && /\/api\/labels(?:\?|$)/.test(url);
      const isTask = method === 'GET' && /\/api\/tasks\/(\d+)(?:\?|$)/.test(url);
      const getJobId = method === 'GET' ? matchAnnotationsGetUrl(url) : null;
      const isAnnPatch = method === 'PATCH' && /\/api\/jobs\/(\d+)\/annotations/.test(url);
      if (!isLabels && !isTask && !getJobId && !isAnnPatch) return;
      const xhrRef = this;
      // Defer JSON parsing so CVAT's own job load/render is never blocked.
      setTimeout(() => {
        const d = extractJsonPayloadFromXhr(xhrRef);
        if (!d) return;
        if (isLabels) ingestCvatLabels(d);
        else if (isTask) {
          if (d.labels) ingestCvatLabels(d.labels);
        } else if (getJobId) {
          ingestCvatAnnotations(getJobId, d);
        } else if (isAnnPatch && Array.isArray(d.shapes)) {
          for (const s of d.shapes) if (Number.isInteger(s.id)) cachedJobShapes.set(s.id, s);
        }
      }, 0);
    });
    return origXhrSend.call(this, nextBody);
  };

  function updateAntispillHeaderButton() {
    installReduxMaskFinishWatcher();
    const btn = document.getElementById('cvat-antispill-mode-button');
    if (!btn) return;
    // CRITICAL: skip DOM writes if mode is unchanged to prevent MutationObserver infinite loops!
    if (btn.dataset.antispillMode === antispillSettings.mode) return;
    btn.dataset.antispillMode = antispillSettings.mode;
    const meta = ANTISPILL_MODE_META[antispillSettings.mode];
    const icon = btn.querySelector('[data-role="icon"]');
    const label = btn.querySelector('[data-role="label"]');
    if (icon) {
      if (icon.textContent !== meta.icon) icon.textContent = meta.icon;
      icon.style.color = meta.color;
    }
    if (label) {
      if (label.textContent !== meta.short) label.textContent = meta.short;
      label.style.color = meta.color;
    }
    btn.title = `Tách mask: ${meta.label} — Click đổi (Tách biên → Ghi đè → Tắt) · Alt+M · Chuột phải: Quy tắc`;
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
    pop.style.cssText = `position:fixed;top:${Math.round(rect.bottom + 6)}px;left:${Math.max(8, Math.min(window.innerWidth - 332, Math.round(rect.left - 120)))}px;z-index:2147483647;width:324px;background:#111827;border:1px solid #334155;border-radius:10px;padding:12px;color:#f1f5f9;font:12px "Segoe UI",system-ui,sans-serif;box-shadow:0 12px 32px rgba(0,0,0,0.5);display:flex;flex-direction:column;gap:9px;`;

    const renderContent = () => {
      pop.replaceChildren();
      const header = document.createElement('div');
      header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #1f2937;padding-bottom:6px;';
      const title = document.createElement('strong');
      title.textContent = 'Quy tắc tách mask';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'background:none;border:none;color:#94a3b8;font-size:16px;cursor:pointer;';
      closeBtn.onclick = () => { pop.remove(); antispillPopoverEl = null; };
      header.append(title, closeBtn);
      pop.appendChild(header);

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:6px;';
      const cleanBtn = document.createElement('button');
      cleanBtn.type = 'button';
      cleanBtn.textContent = 'Khử đè frame này';
      cleanBtn.style.cssText = 'flex:1;padding:6px 8px;border-radius:6px;border:1px solid #10b981;background:#065f46;color:#ecfdf5;font-size:11.5px;font-weight:600;cursor:pointer;';
      cleanBtn.onclick = () => void cleanCurrentFrameMasks();
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.textContent = 'Hoàn tác cắt';
      undoBtn.style.cssText = 'padding:6px 8px;border-radius:6px;border:1px solid #475569;background:#1e293b;color:#e2e8f0;font-size:11.5px;font-weight:600;cursor:pointer;';
      undoBtn.onclick = () => void undoLastAntispillCut();
      actions.append(cleanBtn, undoBtn);
      pop.appendChild(actions);

      const fitBtn = cleanBtn.cloneNode(false);
      fitBtn.textContent = 'Cắt đầu theo người · frame này';
      fitBtn.onclick = () => void applyRealtimeAfterMaskFinish(null, false, true);
      const fitLabel = document.createElement('label');
      const fitCheck = document.createElement('input');
      fitCheck.type = 'checkbox';
      fitCheck.checked = !!antispillSettings.fitHead;
      fitCheck.onchange = () => saveAntispillSettings({ ...antispillSettings, fitHead: fitCheck.checked });
      fitLabel.append(fitCheck, ' Tự cắt head theo person khi nhấn ✓ hoặc N');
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
        chip.appendChild(del);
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
      cutLbl.textContent = 'Cắt tối đa:';
      const cutSlider = document.createElement('input');
      cutSlider.type = 'range';
      cutSlider.min = '5';
      cutSlider.max = '100';
      cutSlider.step = '5';
      cutSlider.value = String(antispillSettings.maxCutPercent);
      cutSlider.style.cssText = 'flex:1;';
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
      const ids = parseCvatRouteIds();
      const store = findCvatReduxStore();
      const liveStates = store?.getState()?.annotation?.annotations?.states;
      const liveMasks = Array.isArray(liveStates) ? liveStates.filter((s) => s.shapeType === 'mask' && !s.outside).length : 0;
      const frame = store?.getState()?.annotation?.player?.frame?.number ?? getActiveFrameNumber();
      hint.textContent = store
        ? `Realtime: ✅ BẬT · Job #${ids.jobId ?? '?'} · Frame ${frame ?? '?'} · ${liveMasks} mask live. Bấm ✓ khi vẽ xong là cắt ngay, không cần F5!`
        : `Realtime: ⚠ Fallback API · Job #${ids.jobId ?? '?'} · Frame ${frame ?? '?'} · ${cachedJobShapes.size} shape · ${cachedLabelNameById.size} nhãn.`;
      pop.appendChild(hint);

      const syncRow = document.createElement('div');
      syncRow.style.cssText = 'display:flex;gap:6px;';
      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.textContent = 'Tải lại cache Job';
      reloadBtn.style.cssText = 'flex:1;padding:4px 8px;border-radius:6px;border:1px solid #334155;background:#0f172a;color:#93c5fd;font-size:11px;cursor:pointer;';
      reloadBtn.onclick = async () => {
        const route = parseCvatRouteIds();
        if (!route.jobId) return;
        reloadBtn.textContent = 'Đang tải…';
        reloadBtn.disabled = true;
        await ensureAntispillData(route.jobId, route.taskId, true);
        renderContent();
        showAntispillToast(`Đã tải cache: ${cachedJobShapes.size} shape, ${cachedLabelNameById.size} nhãn.`, 'success', 2600);
      };
      syncRow.appendChild(reloadBtn);
      pop.appendChild(syncRow);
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
    // Alt+M: đổi nhanh chế độ Chống tràn / Ghi đè / Tắt
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'm' && !isEditing(event.target)) {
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
    ['clean-frame', 'Khử đè frame này', ''],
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
      const note = document.createElement('p'); note.textContent = 'Các phím mask dùng khi thanh mask mở. Draw rectangle dùng trong màn hình annotation. Gán bằng bàn phím; xóa bằng Backspace/Delete. Chế độ tách mask: Alt+M hoặc nút trên thanh công cụ ngang.'; note.className = 'shortcut-help'; table.appendChild(note);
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
    button('Quy tắc tách mask', () => {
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

  function installSettingsButton() {
    const fullscreen = document.querySelector('.cvat-annotation-header-fullscreen-button');
    if (!fullscreen || !fullscreen.parentElement) return;

    // Nút chuyển chế độ Chống tràn / Ghi đè / Tắt ngay trên thanh công cụ ngang CVAT
    let modeButton = document.getElementById('cvat-antispill-mode-button');
    if (!modeButton) {
      modeButton = document.createElement('button');
      modeButton.id = 'cvat-antispill-mode-button';
      modeButton.type = 'button';
      modeButton.className = 'ant-btn ant-btn-link cvat-annotation-header-button';
      const icon = document.createElement('span');
      icon.setAttribute('data-role', 'icon');
      icon.style.cssText = 'font-size:18px;line-height:22px';
      const label = document.createElement('span');
      label.setAttribute('data-role', 'label');
      label.style.cssText = 'font-weight:600';
      modeButton.append(icon, label);
      modeButton.onclick = cycleAntispillMode;
      modeButton.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleAntispillPopover(modeButton);
      };
    }

    let button = document.getElementById('cvat-shortcut-settings-button');
    if (!button) {
      button = document.createElement('button');
      button.id = 'cvat-shortcut-settings-button';
      button.type = 'button';
      button.className = 'ant-btn ant-btn-link cvat-annotation-header-button';
      button.title = 'Cấu hình phím tắt đổi label';
      const icon = document.createElement('span');
      icon.textContent = '⌨';
      icon.style.cssText = 'font-size:20px;line-height:22px';
      const label = document.createElement('span');
      label.textContent = 'Phím tắt';
      button.append(icon, label);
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
        const ids = parseCvatRouteIds();
        if (ids.jobId !== cachedJobId) {
          cachedJobId = ids.jobId;
          cachedTaskId = ids.taskId;
          cachedJobShapes.clear();
          shapesLoadedForJob = null;
        }
        if (!ids.jobId && antispillPopoverEl) {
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
    const cleanFrameKey = maskSettings['clean-frame'];
    if (cleanFrameKey && cleanFrameKey === keyName(event)) {
      if (isEditing(event.target) || !document.querySelector('.cvat-objects-sidebar')) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.type === 'keydown' && !event.repeat) void cleanCurrentFrameMasks();
      return;
    }
    const rectKey = maskSettings.rectangle;
    if (rectKey && rectKey === keyName(event)) {
      if (isEditing(event.target)) return;
      const control = document.querySelector('.cvat-draw-rectangle-control:not(.cvat-disabled-canvas-control)');
      if (!control) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.type === 'keydown' && !event.repeat) void activateRectangleDrawing(control);
      return;
    }
    const toolbox = [...document.querySelectorAll('.cvat-brush-tools-toolbox')].find(isVisible);
    const action = toolbox && maskActions.find(([id]) => maskSettings[id] && maskSettings[id] === keyName(event));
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
    const mapping = shortcuts.find(item => item.shortcut === keyName(event));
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