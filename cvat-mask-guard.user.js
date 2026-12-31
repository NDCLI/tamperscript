// ==UserScript==
// @name         CVAT Mask Guard
// @namespace    cvat-internal-mask-guard
// @version      1.0.0
// @description  Ngăn mask rỗng khi vẽ hoặc sửa và tìm mask lỗi trong frame hiện tại.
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

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { maskProblem };
    return;
  }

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

  function showScan() {
    const store = findStore();
    const ann = store?.getState()?.annotation;
    if (!ann) return notify('Chưa đọc được danh sách mask của CVAT. Hãy thử khi job đã mở.');
    const frame = ann.player?.frame?.number;
    const bad = ann.annotations.states.filter(s => s.shapeType === 'mask' && maskProblem(s.points));
    const previous = document.getElementById('cvat-mask-guard-panel');
    if (previous) previous.remove();
    const panel = document.createElement('div');
    panel.id = 'cvat-mask-guard-panel';
    panel.style.cssText = 'position:fixed;bottom:64px;right:20px;z-index:2147483647;width:320px;max-height:45vh;overflow:auto;padding:12px;background:#172033;color:white;border-radius:8px;font:14px/1.4 system-ui;box-shadow:0 4px 18px #0006';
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
    hint.textContent = bad.length ? 'Kiểm tra thẻ được đánh dấu rồi sửa hoặc xóa thủ công nếu đúng mask lỗi.' : 'Không thấy mask lỗi trong danh sách frame đang hiển thị.';
    panel.appendChild(hint);
    document.body.appendChild(panel);
  }

  function installButton() {
    if (!location.pathname.includes('/jobs/') || document.getElementById('cvat-mask-guard-button')) return;
    const button = document.createElement('button');
    button.id = 'cvat-mask-guard-button';
    button.textContent = 'Kiểm tra mask';
    button.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:2147483646;padding:7px 12px;border:1px solid #64748b;border-radius:7px;background:#172033;color:white;cursor:pointer;font:13px system-ui';
    button.onclick = showScan;
    document.body.appendChild(button);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installButton, { once: true });
  else installButton();
  // CVAT can navigate to a job without a full page load.
  setInterval(installButton, 3000);
})();
