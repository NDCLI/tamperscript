// ==UserScript==
// @name         CVAT Mask Guard
// @namespace    cvat-internal-mask-guard
// @version      1.1.0
// @description  Kiểm tra và khôi phục mask lỗi từ bản hợp lệ gần nhất trên thanh công cụ CVAT.
// @match        http://10.43.2.147:8080/*
// @match        http://10.43.2.12:8080/*
// @run-at       document-start
// @grant        none
// @updateURL    https://raw.githubusercontent.com/NDCLI/tamperscript/main/cvat-mask-guard.user.js
// @downloadURL  https://raw.githubusercontent.com/NDCLI/tamperscript/main/cvat-mask-guard.user.js
// ==/UserScript==

(() => {
  'use strict';

  // CVAT stores alternating background/foreground runs followed by an inclusive bbox.
  // cropMask in CVAT 2.57 also rejects a mask with only one occupied row or column.
  function maskProblem(points) {
    if (!Array.isArray(points) || points.length < 5) return 'Thiếu dữ liệu pixel';
    const [left, top, right, bottom] = points.slice(-4);
    if (![left, top, right, bottom].every(Number.isSafeInteger) ||
        left < 0 || top < 0 || right < left || bottom < top) return 'Khung mask không hợp lệ';
    const width = right - left + 1;
    const total = width * (bottom - top + 1);
    if (!Number.isSafeInteger(total)) return 'Khung mask không hợp lệ';
    let offset = 0, minX = Infinity, maxX = -1, minY = Infinity, maxY = -1;
    for (let i = 0; i < points.length - 4; i++) {
      const run = points[i];
      if (!Number.isSafeInteger(run) || run < 0 || run > total - offset) return 'Dữ liệu pixel không hợp lệ';
      if (i % 2 === 1 && run) {
        const end = offset + run - 1;
        const firstY = Math.floor(offset / width), lastY = Math.floor(end / width);
        minY = Math.min(minY, firstY);
        maxY = Math.max(maxY, lastY);
        minX = Math.min(minX, firstY === lastY ? offset % width : 0);
        maxX = Math.max(maxX, firstY === lastY ? end % width : width - 1);
      }
      offset += run;
    }
    if (offset !== total) return 'Dữ liệu pixel không khớp khung';
    if (maxX < 0) return 'Mask rỗng';
    if (minX === maxX || minY === maxY) return 'Mask chỉ còn một hàng hoặc cột pixel';
    return null;
  }

  function recoveryKey(job, frame, state) {
    if (!Number.isInteger(job) || !Number.isInteger(frame) || !Number.isInteger(state?.clientID) ||
        !Number.isInteger(state.label?.id) || state.shapeType !== 'mask') return null;
    return [job, frame, state.clientID, state.serverID ?? 'new', state.label.id].join('/');
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { maskProblem, recoveryKey };
    return;
  }

  const backups = new Map();
  const restoring = new Set();
  function currentContext() {
    const store = findStore();
    const ann = store?.getState()?.annotation;
    const job = ann?.job?.instance;
    const frame = ann?.player?.frame?.number;
    if (!job || Number(location.pathname.match(/\/jobs\/(\d+)/)?.[1]) !== Number(job.id) ||
        ann.job.fetching || ann.player?.frame?.fetching || !Array.isArray(ann.annotations?.states)) return null;
    return { store, ann, job, frame };
  }

  function remember(event) {
    const state = event.detail?.state;
    if (state?.shapeType !== 'mask' || maskProblem(state.points) || state.points.length > 200000) return;
    const ctx = currentContext();
    const key = ctx && recoveryKey(Number(ctx.job.id), ctx.frame, state);
    if (!key) return;
    backups.delete(key);
    backups.set(key, [...state.points]);
    if (backups.size > 24) backups.delete(backups.keys().next().value);
  }

  async function restoreKnownMasks() {
    const ctx = currentContext();
    if (!ctx) return 0;
    let count = 0;
    for (const state of ctx.ann.annotations.states) {
      const key = recoveryKey(Number(ctx.job.id), ctx.frame, state);
      const points = key && backups.get(key);
      if (!points || restoring.has(key) || state.lock || !maskProblem(state.points) || maskProblem(points)) continue;
      const now = currentContext();
      if (!now || now.job !== ctx.job || now.frame !== ctx.frame ||
          !now.ann.annotations.states.includes(state)) continue;
      restoring.add(key);
      const before = state.points;
      try {
        state.points = [...points];
        await state.save();
        count++;
      } catch {
        state.points = before;
      } finally {
        restoring.delete(key);
      }
    }
    if (count) {
      const now = currentContext();
      if (now && now.job === ctx.job && now.frame === ctx.frame) {
        const states = await ctx.job.annotations.get(ctx.frame, false, now.ann.annotations.filters || []);
        const z = states.map(s => Number.isFinite(s.zOrder) ? s.zOrder : 0);
        now.store.dispatch({ type: 'UPDATE_ANNOTATIONS_SUCCESS', payload: {
          states, history: await ctx.job.actions.get(), minZ: z.length ? Math.min(...z) : 0, maxZ: z.length ? Math.max(...z) : 0,
        } });
      }
    }
    return count;
  }

  let repairTimer;
  document.addEventListener('canvas.editstart', remember, true);
  document.addEventListener('canvas.edited', () => {
    clearTimeout(repairTimer);
    repairTimer = setTimeout(() => {
      void restoreKnownMasks().then(n => {
        if (n) notify('Đã khôi phục ' + n + ' mask từ bản hợp lệ gần nhất.');
      }).catch(() => notify('Chưa xác nhận được kết quả khôi phục. Hãy kiểm tra mask.'));
    }, 700);
  }, true);

  let noticeTimer;
  function notify(message) {
    let box = document.getElementById('cvat-mask-guard-notice');
    if (!box) {
      box = document.createElement('div');
      box.id = 'cvat-mask-guard-notice';
      box.setAttribute('role', 'status');
      box.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:2147483647;max-width:340px;padding:12px;background:#713f12;color:white;border-radius:8px;font:14px/1.4 system-ui;pointer-events:none';
      document.body.appendChild(box);
    }
    box.textContent = 'Mask Guard · ' + message;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => box.remove(), 6500);
  }

  function guardCompletion(event) {
    const detail = event.detail;
    if (detail?.state?.shapeType !== 'mask') return;
    if (event.type === 'canvas.edited' && detail.operation === 'move') return;
    const points = event.type === 'canvas.edited' ? detail.points : detail.state.points;
    const problem = maskProblem(points);
    if (!problem) return;
    // Prevent the CVAT wrapper from committing this particular invalid completion.
    // No existing annotation is deleted or rewritten.
    event.stopImmediatePropagation();
    notify(problem + '. Đã bỏ nét vừa hoàn tất. Nhấn Esc nếu cần rồi vẽ hoặc sửa lại.');
  }

  document.addEventListener('canvas.drawn', guardCompletion, true);
  document.addEventListener('canvas.edited', guardCompletion, true);

  function findStore() {
    const roots = [document.querySelector('#root'), document.querySelector('.cvat-annotation-page')].filter(Boolean);
    const queue = [];
    for (const root of roots) {
      for (const key of Object.keys(root)) {
        if (key.startsWith('__reactContainer$') || key.startsWith('__reactFiber$')) queue.push(root[key]);
      }
    }
    const visited = new Set();
    for (let i = 0; i < queue.length && i < 1600; i++) {
      const fiber = queue[i];
      if (!fiber || visited.has(fiber)) continue;
      visited.add(fiber);
      for (const store of [fiber.memoizedProps?.store, fiber.memoizedProps?.value?.store, fiber.stateNode?.store]) {
        if (typeof store?.getState === 'function' && Array.isArray(store.getState()?.annotation?.annotations?.states)) return store;
      }
      queue.push(fiber.return, fiber.child, fiber.sibling);
    }
    return null;
  }

  async function showScan() {
    try {
      const restored = await restoreKnownMasks();
      if (restored) notify('Đã khôi phục ' + restored + ' mask từ bản hợp lệ gần nhất.');
    } catch {
      notify('Chưa xác nhận được kết quả khôi phục. Hãy kiểm tra mask.');
    }
    const store = findStore();
    const ann = store?.getState()?.annotation;
    if (!ann) return notify('Chưa đọc được danh sách mask của CVAT. Hãy thử khi job đã mở.');
    const frame = ann.player?.frame?.number;
    const bad = ann.annotations.states.filter(s => s.shapeType === 'mask' && maskProblem(s.points));
    const previous = document.getElementById('cvat-mask-guard-panel');
    if (previous) previous.remove();
    const panel = document.createElement('div');
    panel.id = 'cvat-mask-guard-panel';
    const anchor = document.getElementById('cvat-mask-guard-button')?.getBoundingClientRect();
    panel.style.cssText = 'position:fixed;z-index:2147483647;width:340px;max-height:45vh;overflow:auto;padding:12px;background:#172033;color:white;border-radius:8px;font:14px/1.4 system-ui;box-shadow:0 4px 18px #0006';
    panel.style.top = Math.round((anchor?.bottom || 64) + 6) + 'px';
    panel.style.right = '16px';
    const title = document.createElement('strong');
    title.textContent = 'Frame ' + frame + ' · ' + bad.length + ' mask cần kiểm tra';
    const close = document.createElement('button');
    close.textContent = '×';
    close.style.cssText = 'float:right;cursor:pointer';
    close.onclick = () => panel.remove();
    panel.append(close, title);
    for (const state of bad) {
      const row = document.createElement('button');
      row.textContent = '#' + state.clientID + ' · ' + (state.label?.name || '') + ' · ' + maskProblem(state.points);
      row.style.cssText = 'display:block;width:100%;margin-top:6px;text-align:left;cursor:pointer;white-space:normal';
      row.onclick = () => {
        const card = document.getElementById('cvat-objects-sidebar-state-item-' + state.clientID);
        if (card) {
          card.scrollIntoView({ block: 'nearest' });
          card.style.outline = '2px solid #f59e0b';
          setTimeout(() => { card.style.outline = ''; }, 4000);
        } else notify('Không thấy thẻ mask trong danh sách đang hiển thị.');
      };
      panel.appendChild(row);
    }
    const hint = document.createElement('div');
    hint.style.marginTop = '8px';
    hint.textContent = bad.length ? 'Không có bản hợp lệ để khôi phục tự động. Chọn thẻ để kiểm tra và vẽ lại hoặc xóa đúng mask lỗi.' : 'Không thấy mask lỗi trong danh sách frame đang hiển thị.';
    panel.appendChild(hint);
    document.body.appendChild(panel);
  }

  function installButton() {
    if (!location.pathname.includes('/jobs/')) return;
    const fullscreen = document.querySelector('.cvat-annotation-header-fullscreen-button');
    if (!fullscreen?.parentElement) return;
    let button = document.getElementById('cvat-mask-guard-button');
    if (!button) {
      button = document.createElement('button');
      button.id = 'cvat-mask-guard-button';
      button.type = 'button';
      button.title = 'Kiểm tra frame và khôi phục mask lỗi từ bản đã ghi nhớ';
      button.setAttribute('aria-label', 'Kiểm tra và khôi phục mask');
      button.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;gap:6px;flex:0 0 auto;min-width:122px;height:36px;margin:0 4px;padding:0 10px;border:1px solid #64748b;border-radius:7px;background:#172033;color:#fff;cursor:pointer;font:600 13px/1.2 system-ui;white-space:nowrap';
      const ns = 'http://www.w3.org/2000/svg';
      const icon = document.createElementNS(ns, 'svg');
      for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'aria-hidden': 'true' })) icon.setAttribute(k, v);
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', 'M12 2 4 5v6c0 5 3 9 8 11 5-2 8-6 8-11V5z M8 12l3 3 5-6');
      icon.appendChild(path);
      const label = document.createElement('span');
      label.textContent = 'Kiểm tra mask';
      button.append(icon, label);
      button.onclick = () => { void showScan(); };
    }
    // Keep the main userscript's buttons adjacent to the native fullscreen button.
    const anchor = [document.getElementById('cvat-antispill-mode-button'),
      document.getElementById('cvat-shortcut-settings-button'), fullscreen]
      .find(el => el?.parentElement === fullscreen.parentElement);
    if (button.parentElement !== fullscreen.parentElement || button.nextElementSibling !== anchor) {
      anchor.before(button);
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installButton, { once: true });
  else installButton();
  // CVAT can navigate to a job without a full page load.
  setInterval(installButton, 3000);
})();
