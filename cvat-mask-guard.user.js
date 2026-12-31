// ==UserScript==
// @name         CVAT Mask Guard
// @namespace    cvat-internal-mask-guard
// @version      1.2.1
// @description  Bảo vệ nét vẽ, tìm mask lỗi trong cả job và khôi phục hình dạng đã lưu.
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

  // The local installer packages just the emergency panel and its helpers.
  // No URL is loaded into the job and the normal brush listeners are not installed.
  if (typeof location !== 'undefined' && location.protocol === 'file:') {
    const install = document.getElementById('mask-rescue-link');
    if (install && document.currentScript?.hasAttribute('data-mask-rescue')) {
      const body = [maskProblem, findStore, currentContext, sameMask, locateCard, openRescue].map(fn => fn.toString()).join('\n');
      install.href = 'javascript:' + encodeURIComponent("void (() => { 'use strict';\n" + body + '\nopenRescue();\n})()');
      install.removeAttribute('hidden');
      document.getElementById('mask-rescue-missing')?.remove();
    }
    return;
  }

  const backups = new Map();
  const restoring = new Set();
  function currentContext() {
    const store = findStore();
    const ann = store?.getState()?.annotation;
    const job = ann?.job?.instance;
    const frame = ann?.player?.frame?.number;
    if (!job || !Number.isInteger(frame) || !Number.isSafeInteger(job.id) ||
        Number(location.pathname.match(/\/jobs\/(\d+)(?:\/|$)/)?.[1]) !== job.id ||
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

  // Client IDs are shared across frames. Never infer a target from the newest
  // ID, the sidebar order, or the label alone.
  function sameMask(s, item) {
    return s?.shapeType === 'mask' && s.objectType === 'shape' &&
      s.clientID === item.clientID && (s.serverID ?? null) === (item.id ?? null) &&
      s.frame === item.frame && s.label?.id === item.label_id;
  }

  async function locateCard({ store, job }, item, panel, t) {
    const { frame, clientID } = item;
    const pause = () => new Promise(resolve => setTimeout(resolve, 80));
    function stop(vi, en) {
      const err = new Error(t(vi, en));
      err.userMessage = true;
      throw err;
    }
    function read() {
      const ann = store.getState()?.annotation;
      if (!panel.isConnected || ann?.job?.instance !== job || ann.job.fetching ||
          Number(location.pathname.match(/\/jobs\/(\d+)(?:\/|$)/)?.[1]) !== job.id) {
        stop('Job đã thay đổi. Quét lại.', 'Job changed. Rescan.');
      }
      return ann;
    }
    function matches(states) {
      const found = states.filter(s => s.clientID === clientID);
      if (found.length !== 1 || !sameMask(found[0], item)) return false;
      const points = found[0].points;
      return Array.isArray(points) && points.length === item.points.length &&
        points.every((value, index) => value === item.points[index]);
    }
    const manual = () => stop('Chuyển tới frame ' + frame + ' bằng ô số frame, rồi bấm Tìm thẻ.',
      'Go to frame ' + frame + ' using the frame selector, then click Find card.');
    const changed = () => stop('Mask đã đổi hoặc hết lỗi. Quét lại để tránh nhầm thẻ.',
      'Mask changed or was fixed. Rescan to identify the correct card.');
    const start = read().player.frame.number;
    if (!Number.isSafeInteger(clientID) || !Number.isSafeInteger(frame) || !Array.isArray(item.points) ||
        !maskProblem(item.points) || !matches(await job.annotations.get(frame, false, []))) changed();
    const ann = read();
    if (ann.player.frame.number !== start || ann.player.frame.fetching) manual();
    if (frame !== start) {
      if (ann.editing?.objectState || ann.canvas?.brushTools?.visible || ann.annotations.saving?.uploading ||
          ann.job.saving || ann.player.playing || ann.player.navigationBlocked || ann.canvas?.ready === false) {
        stop('Dừng phát, hoàn tất nét vẽ và chờ lưu xong trước khi đổi frame.',
          'Pause playback, finish drawing and wait for saving to complete before switching frames.');
      }
      // Use CVAT's own frame selector so navigation checks remain in effect.
      const input = document.querySelector('.cvat-player-frame-selector input, input.cvat-player-frame-selector');
      if (!input || input.disabled) manual();
      const key = Object.keys(input).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      let move = null;
      for (let node = input[key]; node; node = node.return) {
        for (const props of [node.memoizedProps, node.alternate?.memoizedProps]) {
          if (props?.frameNumber === start && props.startFrame === job.startFrame &&
              props.stopFrame === job.stopFrame && typeof props.onInputChange === 'function') {
            move = props.onInputChange;
            break;
          }
        }
        if (move) break;
      }
      if (!move || frame < job.startFrame || frame > job.stopFrame) manual();
      await move(frame);
      for (let attempt = 0; attempt < 100; attempt++) {
        const now = read();
        if (now.player.frame.number === frame && !now.player.frame.fetching && now.canvas?.ready !== false) break;
        if (now.player.frame.number !== start && now.player.frame.number !== frame) manual();
        await pause();
      }
    }
    function verify() {
      const now = read();
      if (now.player.frame.number !== frame || now.player.frame.fetching || now.canvas?.ready === false) manual();
      if (!now.annotations.states.some(s => s.clientID === clientID)) {
        stop('Không thấy mask trong frame. Kiểm tra bộ lọc rồi quét lại.',
          'Mask is missing from this frame. Check filters and rescan.');
      }
      if (!matches(now.annotations.states)) changed();
      return now;
    }
    if (verify().sidebarCollapsed) {
      document.querySelector('.cvat-objects-sidebar-sider')?.click();
      await pause();
    }
    const tab = document.querySelector('.cvat-objects-sidebar-tabs [role="tab"][id$="-tab-objects"]');
    if (tab && tab.getAttribute('aria-selected') !== 'true') tab.click();
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = verify();
      const card = document.getElementById('cvat-objects-sidebar-state-item-' + clientID);
      if (!current.sidebarCollapsed && card?.getClientRects().length && card.getBoundingClientRect().width > 0 &&
          (!tab || tab.getAttribute('aria-selected') === 'true')) {
        // Keep the rescue panel clear of the card and its Edit menu.
        panel.style.left = '62px';
        panel.style.right = 'auto';
        card.scrollIntoView({ block: 'center', inline: 'nearest' });
        for (const effect of document.getAnimations?.() || []) {
          if (effect.id === 'cvat-guard-highlight') effect.cancel();
        }
        card.animate([
          { boxShadow: 'inset 0 0 0 4px #f97316' },
          { boxShadow: 'inset 0 0 0 4px #f97316', offset: 0.9 },
          { boxShadow: 'inset 0 0 0 4px transparent' },
        ], { duration: 8000, id: 'cvat-guard-highlight' });
        return;
      }
      await pause();
    }
    stop('Mở tab Objects rồi bấm Tìm thẻ lần nữa.', 'Open Objects and click Find card again.');
  }

  // Also runs as a one-shot bookmark in a tab opened before installation.
  // Keep dependencies in sync with the local installer above.
  function openRescue() {
    const allowed = ['http://10.43.2.147:8080', 'http://10.43.2.12:8080'];
    if (!allowed.includes(location.origin)) {
      alert('Chỉ dùng trên hai máy chủ CVAT nội bộ. / Open an internal CVAT job first.');
      return;
    }
    const previous = document.getElementById('cvat-mask-rescue');
    if (previous) { previous.scrollTop = 0; return; }
    const initial = currentContext();
    if (!initial || typeof initial.job.annotations?.export !== 'function') {
      alert('Chưa đọc được job đang mở. Giữ nguyên tab. / Job unavailable. Keep this tab open.');
      return;
    }
    const { job, store } = initial;
    let english = false, busy = false;
    const t = (vi, en) => english ? en : vi;
    const panel = document.createElement('div');
    panel.id = 'cvat-mask-rescue';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'CVAT Mask Rescue');
    panel.style.cssText = 'position:fixed;top:104px;right:16px;z-index:2147483647;width:min(398px,calc(100vw - 32px));max-height:calc(100vh - 124px);overflow:auto;box-sizing:border-box;padding:16px;background:#fff;color:#17263d;border:1px solid #cbd5e1;border-radius:12px;box-shadow:0 12px 32px #0f172a33;font:14px/1.5 system-ui';
    const add = (parent, tag, text, css = '') => {
      const el = document.createElement(tag);
      el.textContent = text;
      el.style.cssText = css;
      parent.appendChild(el);
      return el;
    };
    function button(parent, title, action, color = '#155e75') {
      const el = add(parent, 'button', title, 'cursor:pointer;margin:4px 6px 2px 0;padding:6px 10px;border:0;border-radius:6px;color:white;font:600 13px system-ui;background:' + color);
      el.type = 'button';
      el.onclick = () => run(action);
      return el;
    }
    document.body.appendChild(panel);
    const header = add(panel, 'div', '', 'display:flex;align-items:center;gap:4px');
    add(header, 'strong', 'Mask Rescue · Job #' + job.id, 'flex:1;font-size:16px');
    const language = button(header, 'EN', async () => {
      english = !english;
      language.textContent = english ? 'VI' : 'EN';
      await scan();
    }, '#475569');
    button(header, '×', () => panel.remove(), '#475569');
    const commands = add(panel, 'div', '', 'margin-top:8px');
    const status = add(panel, 'div', '', 'margin:8px 0;color:#075985;white-space:pre-line');
    status.setAttribute('role', 'status');
    const list = add(panel, 'div', '');
    function fail(vi, en) {
      const error = new Error(t(vi, en));
      error.userMessage = true;
      throw error;
    }
    async function run(fn) {
      if (busy) return;
      busy = true;
      try { await fn(); }
      catch (error) {
        status.style.color = '#a52c12';
        status.textContent = error?.userMessage ? error.message :
          t('Chưa xác nhận được kết quả. Giữ nguyên tab và quét lại.', 'Result unconfirmed. Keep this tab open and rescan.');
      } finally { busy = false; }
    }
    function context(frame) {
      const now = currentContext();
      if (!panel.isConnected || !now || now.job !== job || now.store !== store) {
        fail('Job đã thay đổi. Mở lại Cứu mask.', 'Job changed. Reopen Mask Rescue.');
      }
      if (frame != null && now.frame !== frame) {
        fail('Nhập ' + frame + ' vào ô frame của CVAT, nhấn Enter rồi thử lại.',
          'Go to frame ' + frame + ' in CVAT and try again.');
      }
      return now.ann;
    }
    const zero = p => Array.isArray(p) && p.length === 4 && p.every(v => v === 0);
    const writable = (s, item) => sameMask(s, item) && !s.lock && !s.hidden && !s.outside &&
      !s.isGroundTruth && s.parentID == null && zero(s.points);
    function checkTarget(item, restoring) {
      const ann = context(item.frame);
      if (ann.annotations.saving?.uploading || ann.job.saving || ann.player.playing ||
          ann.editing?.objectState || ann.canvas?.brushTools?.visible || ann.canvas?.ready === false) {
        fail('Hãy dừng phát, kết thúc chỉnh sửa và chờ CVAT lưu xong.', 'Pause playback and finish any edits or saves first.');
      }
      const matches = ann.annotations.states.filter(s => s.clientID === item.clientID);
      if (matches.length !== 1 || !writable(matches[0], item)) {
        fail('Mask đã đổi, đang ẩn, bị lọc hoặc bị khóa. Hãy kiểm tra và quét lại.',
          'Mask changed, hidden, filtered or locked. Check it and rescan.');
      }
      if (restoring && globalThis.cvat?.config?.removeUnderlyingMaskPixels?.enabled !== false) {
        fail('Cần tắt Remove underlying pixels để tránh ảnh hưởng mask khác.',
          'Turn off Remove underlying pixels to protect other masks.');
      }
      return ann;
    }
    async function savedPoints(item) {
      const result = await globalThis.cvat.server.request('/api/jobs/' + job.id + '/annotations',
        { method: 'get' }, { fetchAll: false });
      const rows = result?.data?.shapes?.filter(s => s.id === item.id);
      const shape = rows?.length === 1 && rows[0];
      const frame = context(item.frame).player.frame.data;
      if (!shape || shape.type !== 'mask' || shape.frame !== item.frame || shape.label_id !== item.label_id ||
          shape.outside || maskProblem(shape.points) || !(shape.points.at(-2) < frame?.width) ||
          !(shape.points.at(-1) < frame?.height)) {
        fail('Không tìm thấy bản lưu hợp lệ khớp chính xác. Giữ nguyên mask.',
          'No valid saved copy matches this exact mask. Left unchanged.');
      }
      return [...shape.points];
    }
    async function repair(item) {
      const restoring = item.id != null;
      const name = 'Mask #' + item.clientID + ' · Frame ' + item.frame;
      checkTarget(item, restoring);
      status.style.color = '#075985';
      status.textContent = t('Đang kiểm tra…', 'Checking…');
      const points = restoring ? await savedPoints(item) : null;
      checkTarget(item, restoring);
      const ask = restoring ?
        t('Lấy lại hình dạng đã lưu trên máy chủ? Các nét chưa lưu trong mask này không có trong bản đó.',
          'Restore the saved shape from the server? It does not include unsaved strokes on this mask.') :
        t('Chỉ bỏ mask mới rỗng này khỏi bản nháp? Bạn sẽ cần vẽ lại nếu muốn giữ đối tượng.',
          'Discard just this new empty mask from the draft? Redraw it if you need this object.');
      if (!window.confirm(name + '\n' + ask + '\n' + t('Chưa lưu lên máy chủ.', 'This will not save the job.'))) {
        status.textContent = t('Đã hủy. Không thay đổi dữ liệu.', 'Cancelled. Nothing changed.');
        return;
      }
      // Re-read the collection after every wait. Never write a stale Redux object.
      const states = await job.annotations.get(item.frame, false, []);
      const found = states.filter(s => s.clientID === item.clientID);
      const target = found.length === 1 && found[0];
      checkTarget(item, restoring);
      if (!writable(target, item) || (!restoring && target.source !== 'manual')) {
        fail('Dữ liệu đã thay đổi. Hãy quét lại.', 'Data changed. Rescan before proceeding.');
      }
      let updated;
      if (restoring) {
        target.points = points;
        updated = await target.save();
        if (!sameMask(updated, item) || maskProblem(updated.points)) {
          fail('Chưa xác nhận được mask đã khôi phục. Hãy quét lại.', 'Restore not verified. Rescan.');
        }
      } else if (!await target.delete(item.frame, false)) {
        fail('CVAT chưa bỏ mask. Hãy kiểm tra lại.', 'CVAT did not remove the mask.');
      }
      const history = await job.actions.get();
      context(item.frame);
      if (restoring) {
        store.dispatch({ type: 'UPDATE_ANNOTATIONS_SUCCESS',
          payload: { states: [updated], history, minZ: updated.zOrder, maxZ: updated.zOrder } });
      } else {
        store.dispatch({ type: 'REMOVE_OBJECT_SUCCESS', payload: { objectState: target, history } });
      }
      await scan(name + ' · ' + (restoring ? t('Đã khôi phục.', 'Restored.') : t('Đã bỏ mask rỗng.', 'Empty mask discarded.')) +
        t(' Kiểm tra rồi nhấn Ctrl+S để lưu.', ' Review and press Ctrl+S to save.'));
    }
    async function backup() {
      context();
      const data = await job.annotations.export();
      context();
      const file = new Blob([JSON.stringify({ jobID: job.id, draft: data })], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(file);
      link.download = 'cvat-job-' + job.id + '-draft-' + Date.now() + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      status.textContent = t('Bản JSON để đối chiếu, không phải tệp nhập trực tiếp vào CVAT.',
        'This JSON is for reference, not direct CVAT import.');
    }
    function showItem(item) {
      const row = add(list, 'div', '', 'border-top:1px solid #dbe3ec;padding:10px 0');
      const label = job.labels?.find(l => l.id === item.label_id)?.name || 'Label ' + item.label_id;
      add(row, 'strong', 'Frame ' + item.frame + ' · #' + item.clientID + ' · ' + label);
      const isEmpty = zero(item.points);
      const saved = Number.isSafeInteger(item.id) && item.id > 0;
      const description = isEmpty ? (saved ? t('Mask rỗng · Đã từng lưu', 'Empty mask · Previously saved') :
        t('Mask rỗng · Chưa có bản trên máy chủ', 'Empty mask · No saved copy')) :
        t(maskProblem(item.points), 'Check mask dimensions and pixel data manually.');
      add(row, 'div', description, 'color:#92400e;margin:3px 0');
      button(row, t('Tìm thẻ', 'Find card'), async () => {
        status.style.color = '#075985';
        status.textContent = t('Đang tìm thẻ ở frame ', 'Looking for the card on frame ') + item.frame + '…';
        await locateCard(initial, item, panel, t);
        status.textContent = 'Frame ' + item.frame + ' · ' + label + ' · #' + item.clientID +
          t(' · Đã tô viền cam trong Objects. Chọn ⋮ → Edit để sửa.', ' · Highlighted in orange in Objects. Choose ⋮ → Edit to edit.');
      });
      if (isEmpty && Number.isSafeInteger(item.clientID) && Number.isSafeInteger(item.frame) &&
          Number.isSafeInteger(item.label_id) && (saved || (item.id == null && item.source === 'manual'))) {
        button(row, saved ? t('Khôi phục bản đã lưu', 'Restore saved mask') :
          t('Bỏ mask mới rỗng', 'Discard empty draft mask'), () => repair(item), saved ? '#0f766e' : '#9a3412');
      }
    }
    async function scan(note = '') {
      context();
      commands.replaceChildren();
      button(commands, t('Quét lại', 'Rescan'), () => scan());
      button(commands, t('Tải bản nháp JSON', 'Download draft JSON'), backup, '#475569');
      status.style.color = '#075985';
      status.textContent = t('Đang đọc bản nháp…', 'Reading draft…');
      list.replaceChildren();
      const data = await job.annotations.export();
      if (!Array.isArray(data?.shapes)) fail('Không đọc được danh sách mask.', 'Mask list unavailable.');
      const bad = data.shapes.filter(s => s.type === 'mask' && maskProblem(s.points));
      const last = context().annotations.history?.undo?.at(-1);
      status.textContent = (note ? note + '\n' : '') + (bad.length ?
        t('Cả job · ' + bad.length + ' mask cần kiểm tra. Bấm Tìm thẻ để mở đúng frame và tô sáng trong Objects.',
          'Job · ' + bad.length + ' masks to review. Find card opens the frame and highlights the mask in Objects.') :
        t('Không thấy mask lỗi trong danh sách shape của job.', 'No mask issues found in job shapes.'));
      if (bad.length) {
        if (last) add(list, 'div', t('Thao tác cuối', 'Last action') + ' · ' + last[0] + ' · Frame ' + last[1]);
        add(list, 'div', t('Nếu chính thao tác cuối gây lỗi, nhấn Ctrl+Z trong CVAT rồi quét lại. Bỏ mask rỗng chỉ loại bản nháp lỗi, không lấy lại nét vẽ.',
          'If the last action caused the error, press Ctrl+Z in CVAT and rescan. Discarding an empty mask cannot restore its pixels.'),
          'font-size:13px;color:#475569;margin:6px 0 10px');
        for (const item of bad) showItem(item);
      }
    }
    void run(scan);
  }

  function showScan() {
    const ctx = currentContext();
    if (!ctx) return notify('Chưa đọc được danh sách mask của CVAT. Hãy thử khi job đã mở.');
    const { ann, frame } = ctx;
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
      const item = { clientID: state.clientID, id: state.serverID, label_id: state.label?.id,
        frame, points: state.points?.slice() };
      row.onclick = async () => {
        try {
          await locateCard(ctx, item, panel, vi => vi);
          hint.textContent = 'Đã tô viền cam cho mask #' + item.clientID + ' trong Objects ở frame ' + frame + '.';
        } catch (error) {
          hint.textContent = error?.userMessage ? error.message : 'Chưa xác định được thẻ. Hãy kiểm tra lại frame.';
        }
      };
      panel.appendChild(row);
    }
    const hint = document.createElement('div');
    hint.style.marginTop = '8px';
    hint.textContent = bad.length ? 'Chọn một mask để tìm thẻ tương ứng. Dùng Cứu mask để kiểm tra bản đã lưu.' : 'Không thấy mask lỗi trong danh sách frame đang hiển thị.';
    panel.appendChild(hint);
    const rescue = document.createElement('button');
    rescue.type = 'button';
    rescue.textContent = 'Cứu mask · Quét cả job';
    rescue.style.cssText = 'margin-top:10px;padding:6px 12px;background:#ccfbf1;color:#134e4a;border:0;border-radius:5px;cursor:pointer';
    rescue.onclick = () => { panel.remove(); openRescue(); };
    panel.appendChild(rescue);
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
      button.title = 'Kiểm tra frame hoặc quét cả job để tìm và cứu mask lỗi';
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
