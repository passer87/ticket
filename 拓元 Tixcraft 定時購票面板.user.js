// ==UserScript==
// @name         拓元 Tixcraft 定時購票面板
// @namespace    local.tixcraft.timed
// @version      4.2
// @description  票區與場次下拉選單、避開身障席、選填購票序號(含自動確認彈窗)、預填同行者姓名(預設4張)、驗證碼輸滿4碼自動送出
// @match        https://tixcraft.com/*
// @match        https://*.tixcraft.com/*
// @updateURL    https://raw.githubusercontent.com/passer87/ticket/main/%E6%8B%93%E5%85%83%20Tixcraft%20%E5%AE%9A%E6%99%82%E8%B3%BC%E7%A5%A8%E9%9D%A2%E6%9D%BF.user.js
// @downloadURL  https://raw.githubusercontent.com/passer87/ticket/main/%E6%8B%93%E5%85%83%20Tixcraft%20%E5%AE%9A%E6%99%82%E8%B3%BC%E7%A5%A8%E9%9D%A2%E6%9D%BF.user.js
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const CFG_KEY = 'tx_timed_cfg_v2', STATE_KEY = 'tx_timed_state_v2', HOST_ID = 'tx-shadow-host-v2';
  const RETRY_MS = 20000, RUN_WIN_MS = 120000, BOUNCE_MS = 800, PAGE_WAIT_MS = 5000, RELOAD_MS = 700, STEP_DELAY_MS = 400, NAV_WAIT_MS = 3500, LOOP_MS = 60;
  const MAX_HOPS = 20, MAX_VERIFY = 2;

  const SOLD_OUT = /已售完|售完|無票|暫無|sold\s*out/i;
  const WHEELCHAIR = /身心障礙|身障|輪椅|陪同/i;
  const BUY_RE = /立即訂購/;
  const OK_RE = /^(確定|確認|是|OK|Confirm)$/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const pad = (n) => String(n).padStart(2, '0');
  const qs = (sel, root = document) => root.querySelector(sel);
  const qsa = (sel, root = document) => [...root.querySelectorAll(sel)];
  const visible = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
  const kws = (s) => (s || '').split(/[,，、;；]+/).map((x) => x.trim()).filter(Boolean);
  const matchAny = (text, list) => !list.length || list.some((k) => text.includes(k));

  const store = (s, k, v) => { try { return v === undefined ? JSON.parse(s.getItem(k) || 'null') : (v === null ? s.removeItem(k) : s.setItem(k, JSON.stringify(v))); } catch (e) { return null; } };
  const cfg = (v) => store(localStorage, CFG_KEY, v) || {};
  const state = (v) => store(sessionStorage, STATE_KEY, v);

  function setInputVal(inp, val) {
    inp.focus();
    inp.value = val;
    ['input', 'change'].forEach((ev) => inp.dispatchEvent(new Event(ev, { bubbles: true })));
  }

  function defaultTime() {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    if (d <= Date.now()) d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function fmtRemain(ms) {
    const s = Math.ceil(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return (h ? `${h}:${pad(m)}` : m) + ':' + pad(s % 60);
  }

  function getPage() {
    const p = location.pathname;
    if (p.startsWith('/ticket/ticket/')) return 'ticket';
    if (p.startsWith('/ticket/area/')) return 'area';
    if (p.startsWith('/ticket/verify/')) return 'verify';
    if (/^\/ticket\/(checkout|order)/.test(p)) return 'checkout';
    if (p.startsWith('/activity/game/')) return 'game';
    if (p.startsWith('/activity/detail/')) return 'detail';
    return 'other';
  }

  const PAGE_NAME = { ticket: '選張數頁', area: '選票區頁', verify: '序號/驗證頁', checkout: '結帳頁', game: '場次頁', detail: '活動介紹頁', other: '其他頁面' };

  const origConfirm = window.confirm.bind(window);
  window.confirm = (msg) => {
    const st = state();
    return (st?.mode === 'running' && Date.now() < st.until) ? true : origConfirm(msg);
  };

  function clickModalOk() {
    for (const m of qsa('.modal.in, .modal.show, [role="dialog"], .swal2-container, .bootbox').filter(visible)) {
      const ok = qsa('button, a, input[type="button"], input[type="submit"]', m).find((b) => visible(b) && !b.disabled && OK_RE.test(norm(b.textContent || b.value)));
      if (ok) { ok.click(); return true; }
    }
    return false;
  }

  const goOrClick = (el) => {
    const dh = el.getAttribute?.('data-href');
    if (dh) location.href = new URL(dh, location.href).href;
    else el.click();
  };

  function getGameBtns() {
    const btns = qsa('[data-href*="/ticket/area/"], a[href*="/ticket/area/"], [data-href*="/ticket/verify/"], a[href*="/ticket/verify/"]');
    return btns.length ? btns : qsa('a, button, [data-href], input[type=button], input[type=submit]').filter((e) => visible(e) && BUY_RE.test(norm(e.textContent || e.value)));
  }

  function cleanLabel(row) {
    const c = row.cloneNode(true);
    qsa('button, a, input', c).forEach((el) => el.remove());
    return norm(c.textContent);
  }

  function listGames() {
    const rows = qsa('#gameList tbody tr, .gridc tbody tr');
    const items = rows.length ? rows.map(cleanLabel) : getGameBtns().map((b) => { const r = b.closest('tr, li') || b.parentElement; return r ? cleanLabel(r) : norm(b.textContent); });
    return [...new Set(items.filter(Boolean))];
  }

  function getAreaLinks() {
    const links = qsa('ul.area-list li a, .area-list a, .zone ul li a').filter((a) => !String(a.id || '').startsWith('group_'));
    return [...new Set(links.length ? links : qsa('.zone a').filter((a) => !String(a.id || '').startsWith('group_')))];
  }

  const cleanArea = (t) => norm(t).replace(/熱賣中|已售完|售完|剩餘\s*\d+|sold\s*out/gi, '').replace(/\s+/g, ' ').trim();
  const listAreas = () => [...new Set(getAreaLinks().map((a) => cleanArea(a.textContent)).filter(Boolean))];

  function fillNames(c) {
    const names = (c.companionNames || []).map((n) => n.trim()).filter(Boolean);
    if (!names.length) return 0;
    const targets = qsa('input[type="text"], input:not([type])').filter((inp) => {
      if (!visible(inp) || inp.disabled || inp.readOnly || inp.value.trim()) return false;
      const attr = `${inp.id} ${inp.name} ${inp.placeholder}`.toLowerCase();
      const lbl = norm((inp.closest('tr, .form-group, .row, li, div') || {}).textContent).toLowerCase();
      if (/verify|captcha|checkcode|promo|coupon|code|phone|tel|email|idcard|identity/.test(attr)) return false;
      return /name|姓名|持票人|購買人/.test(attr + ' ' + lbl);
    });
    let count = 0;
    targets.forEach((inp, i) => { if (names[i]) { setInputVal(inp, names[i]); count++; } });
    return count;
  }

  let tabClickedAt = 0;
  function actDetail() {
    // 場次按鈕已出現在畫面上時，不再點「立即購票」
    if (getGameBtns().length > 0) return false;

    const now = Date.now();
    // 第一次先點擊「立即購票」Tab（不直接跳網址，避免打斷原本的 AJAX 展開）
    if (!tabClickedAt) {
      const tab = qs('li.buy a, a[href="#gameList"], a[href*="/activity/game/"]');
      if (tab && visible(tab)) {
        tabClickedAt = now;
        tab.click();
        return 'clicked';
      }
    }

    // 若點擊 Tab 超過 1.8 秒仍未跳轉也未展開場次表，強制改走直接網址跳轉
    if (tabClickedAt && now - tabClickedAt > 1800) {
      tabClickedAt = now + 99999; // 防止重複執行
      const evId = location.pathname.split('/')[3] || '';
      if (evId) {
        location.href = `${location.origin}/activity/game/${evId}`;
        return 'nav';
      }
    }
    return false;
  }

  function actGame(c) {
    const kList = c.gameMode === '__CUSTOM__' ? kws(c.gameCustom) : (c.gameMode && c.gameMode !== '__ANY__' ? [c.gameMode] : []);
    for (const b of getGameBtns()) {
      const txt = norm((b.closest('tr, li') || b.parentElement || b).textContent);
      if (!SOLD_OUT.test(txt) && matchAny(txt, kList)) { goOrClick(b); return true; }
    }
    return false;
  }

  function actVerify(c) {
    const code = (c.presaleCode || '').trim();
    const inp = qs('input[name="checkCode"], #checkCode, form input[type="text"]');
    if (!code || !inp || !visible(inp)) return false;
    setInputVal(inp, code);
    const btn = qs('button[type="submit"], input[type="submit"], button.btn-primary, button.btn-green', inp.closest('form') || document);
    if (btn && !btn.disabled) btn.click();
    else if (inp.form) inp.form.submit();
    else return false;
    setTimeout(clickModalOk, 100);
    setTimeout(clickModalOk, 300);
    return true;
  }

  function actArea(c) {
    const isAny = !c.areaMode || c.areaMode === '__ANY__';
    const kList = c.areaMode === '__CUSTOM__' ? kws(c.areaCustom) : (!isAny ? [c.areaMode] : []);
    const links = getAreaLinks().filter(visible);
    for (const a of links) {
      const raw = norm(a.textContent);
      if (!raw || SOLD_OUT.test(raw) || (isAny && WHEELCHAIR.test(raw))) continue;
      if (matchAny(cleanArea(raw), kList) || matchAny(raw, kList)) {
        a.scrollIntoView({ block: 'center', behavior: 'instant' });
        a.click();
        return true;
      }
    }
    return false;
  }

  let capBound = false;
  function bindCaptcha(isAuto, sayFn) {
    const code = qs('#TicketForm_verifyCode');
    if (!code || capBound) return;
    capBound = true;
    let locked = false;
    code.addEventListener('input', () => {
      if (locked || !isAuto() || !/^[a-zA-Z0-9]{4}$/.test(code.value.trim())) return;
      const agree = qs('#TicketForm_agree');
      if (agree && !agree.checked) agree.click();
      const btn = qs('#form-ticket-ticket button[type="submit"], button[type="submit"].btn-primary, button.btn-green, button[type="submit"]');
      if (btn && !btn.disabled) {
        locked = true;
        sayFn('驗證碼已滿 4 碼，自動送出！');
        setTimeout(() => btn.click(), 50);
        setTimeout(() => { locked = false; }, 2500);
      }
    });
  }

  function actTicket(c) {
    const sels = qsa('select[id^="TicketForm_ticketPrice"], select[name^="TicketForm[ticketPrice]"]')
      .filter((s) => !s.disabled && visible(s));
    if (!sels.length) return false;

    for (const sel of sels) {
      const nums = qsa('option', sel).map((o) => parseInt(o.value, 10)).filter((n) => !isNaN(n) && n > 0);
      if (!nums.length) continue;
      const n = Math.min(c.quantity, Math.max(...nums));
      sel.value = String(n);
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      setTimeout(() => fillNames(c), 100);

      const agree = qs('#TicketForm_agree');
      if (agree && !agree.checked) { agree.click(); agree.dispatchEvent(new Event('change', { bubbles: true })); }

      const code = qs('#TicketForm_verifyCode');
      if (code) { code.scrollIntoView({ block: 'center', behavior: 'instant' }); code.focus(); }
      return n;
    }
    return false;
  }

  // ---------- 面板與流程 ----------
  let runId = 0;

  function initPanel() {
    if (!document.body || qs('#' + HOST_ID)) return;
    const host = Object.assign(document.createElement('div'), { id: HOST_ID });
    host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        *{box-sizing:border-box;font-family:-apple-system,"Segoe UI","Microsoft JhengHei",sans-serif}
        .panel{--c:#c53030;width:320px;max-height:92vh;overflow-y:auto;background:#fff;color:#222;border:2px solid var(--c);border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.3);font-size:13px}
        .head{display:flex;justify-content:space-between;align-items:center;padding:8px 12px;position:sticky;top:0;z-index:2;background:var(--c);color:#fff;border-radius:8px 8px 0 0;font-weight:bold;font-size:14px}
        .head button{background:none;border:0;color:#fff;cursor:pointer;font-size:16px;font-weight:bold}
        .body{padding:10px 12px 12px;display:flex;flex-direction:column;gap:7px}
        label{display:flex;flex-direction:column;gap:3px;font-size:12px;color:#555}
        input,select{font-size:13px;padding:5px 6px;border:1px solid #bbb;border-radius:6px;color:#222;background:#fff}
        .row{display:flex;gap:5px}.row select{flex:1;min-width:0;text-overflow:ellipsis}.row button{padding:4px 9px;border-radius:6px;border:1px solid #bbb;background:#f3f3f3;cursor:pointer}
        .sub{margin-top:3px;display:none}.grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:4px}.grid3 input{width:100%;font-size:12px;padding:4px 5px}
        .chk{flex-direction:row;align-items:center;gap:6px;font-size:13px;color:#222;cursor:pointer}.chk input{width:15px;height:15px;accent-color:var(--c)}
        .btns{display:flex;gap:8px;margin-top:2px}.btns button{flex:1;padding:7px;border-radius:6px;border:1px solid #bbb;background:#f3f3f3;cursor:pointer;font-size:14px;font-weight:bold}
        .btns .pri{background:var(--c);border-color:var(--c);color:#fff}
        button:disabled,input:disabled,select:disabled{opacity:.5;cursor:not-allowed}
        #status{font-size:12px;color:#333;background:#f6f6f6;border-radius:6px;padding:6px 8px;min-height:32px;word-break:break-all}#where{font-size:11px;color:#888}
      </style>
      <div class="panel">
        <div class="head"><span>拓元定時購票 v4.2</span><button id="min">—</button></div>
        <div class="body" id="body">
          <div id="where"></div>
          <label>開賣時間 (設過去時間=立即執行)<input id="time" type="datetime-local" step="1"></label>
          <label>場次選擇<span class="row"><select id="game_sel"></select><button id="re_game">↻</button></span><input id="game_custom" class="sub" placeholder="場次關鍵字，逗號分隔"></label>
          <label>購票序號 (選填，無則跳過)<input id="presale_code" placeholder="無序號請留空"></label>
          <label>票區／票種選擇<span class="row"><select id="area_sel"></select><button id="re_area">↻</button></span><input id="area_custom" class="sub" placeholder="票區關鍵字，逗號分隔"></label>
          <label>張數 (預設 4 張)<input id="qty" type="number" min="1" max="10" value="4"></label>
          <label>同行者姓名 (第 2~4 張)<div class="grid3"><input id="n2" placeholder="第2張"><input id="n3" placeholder="第3張"><input id="n4" placeholder="第4張"></div></label>
          <label class="chk"><input id="f5" type="checkbox" checked> 到時間／已售完時自動 F5 刷票</label>
          <label class="chk"><input id="auto_cap" type="checkbox" checked> 驗證碼輸滿 4 碼自動按「確認張數」</label>
          <div class="btns"><button id="start" class="pri">開始</button><button id="cancel">取消</button></div>
          <div id="status">尚未開始</div>
        </div>
      </div>`;
    document.body.appendChild(host);

    const $ = (s) => qs(s, root);
    const say = (t) => { $('#status').textContent = t; };
    const LOCK_IDS = ['#time', '#game_sel', '#game_custom', '#re_game', '#presale_code', '#area_sel', '#area_custom', '#re_area', '#qty', '#n2', '#n3', '#n4', '#f5', '#start'];
    const setBusy = (b) => LOCK_IDS.forEach((s) => { $(s).disabled = b; });
    const finish = () => { state(null); setBusy(false); };

    const saved = Object.assign({ time: '', gameMode: '__ANY__', gameCustom: '', presaleCode: '', areaMode: '__ANY__', areaCustom: '', quantity: 4, companionNames: ['', '', ''], reload: true, autoCap: true }, cfg());

    const toggleSub = () => {
      $('#game_custom').style.display = $('#game_sel').value === '__CUSTOM__' ? 'block' : 'none';
      $('#area_custom').style.display = $('#area_sel').value === '__CUSTOM__' ? 'block' : 'none';
    };

    function fillSel(sel, items, cur, anyLabel) {
      const want = sel.value || cur || '__ANY__';
      const list = [...new Set([...items, ...(want && !want.startsWith('__') ? [want] : [])])];
      sel.innerHTML = `<option value="__ANY__">${anyLabel}</option>` +
        list.map((n) => `<option value="${n}">${n}</option>`).join('') +
        `<option value="__CUSTOM__">✏️ 手動輸入關鍵字</option>`;
      sel.value = (want.startsWith('__') || list.includes(want)) ? want : '__ANY__';
      toggleSub();
    }

    const refreshGames = () => fillSel($('#game_sel'), listGames(), saved.gameMode, '⚡ 自動選第一個可買場次');
    const refreshAreas = () => fillSel($('#area_sel'), listAreas(), saved.areaMode, '⚡ 自動選第一個有票票區');

    async function runPage(id, c) {
      const ck = qs('#onetrust-accept-btn-handler, .cookie-accept');
      if (ck && visible(ck)) ck.click();

      const page = getPage();
      $('#where').textContent = '目前頁面: ' + PAGE_NAME[page];

      if (page === 'checkout') {
        const n = fillNames(c);
        say(n ? `🎉 已進入結帳頁並填入 ${n} 位姓名，請完成付款！` : '🎉 已進入結帳流程，請完成付款！');
        return finish();
      }

      const cur = state() || { mode: 'running', until: Date.now() + RUN_WIN_MS };
      const hops = cur.hops || 0;

      if (page === 'verify') {
        const tries = cur.verifyTries || 0;
        if (!(c.presaleCode || '').trim() || tries >= MAX_VERIFY) {
          qs('input[name="checkCode"], #checkCode, form input[type="text"]')?.focus();
          say(tries >= MAX_VERIFY ? `⚠️ 序號已送出 ${tries} 次未過，請手動確認` : '⏸️ 序號頁未填寫序號，請手動輸入送出');
          return setBusy(false);
        }
        say(`自動填入序號並送出 (第 ${tries + 1} 次)...`);
        if (actVerify(c)) return state(Object.assign({}, cur, { hops: hops + 1, from: 'verify', verifyTries: tries + 1 }));
        say('⚠️ 找不到序號欄，請手動輸入'); return setBusy(false);
      }

      if (page === 'other') return say('目前在其他頁面，請前往活動頁或場次頁');
      if (hops >= MAX_HOPS) { say(`已停止: 跳轉超過 ${MAX_HOPS} 次`); return finish(); }

      if (cur.from === page && page !== 'ticket') {
        say(`被導回${PAGE_NAME[page]}，${BOUNCE_MS / 1000} 秒後重試...`);
        await sleep(BOUNCE_MS);
        if (id !== runId) return;
      }

      const isPoll = page === 'detail' || page === 'game' || page === 'area';
      let deadline = Date.now() + (isPoll ? PAGE_WAIT_MS : RETRY_MS);
      say(`執行中 (${PAGE_NAME[page]})...`);

      while (id === runId && Date.now() < deadline) {
        if (page === 'detail') {
          if (actGame(c)) {
            state(Object.assign({}, cur, { hops: hops + 1, from: page }));
            say(`已點選「立即訂購」，等待頁面跳轉... (第 ${hops + 1} 次)`);
            await sleep(NAV_WAIT_MS);
            return;
          }
          const det = actDetail();
          if (det === 'clicked') {
            say('已點擊「立即購票」，等待場次列表展開...');
            await sleep(STEP_DELAY_MS);
            continue;
          }
          if (det === 'nav') {
            state(Object.assign({}, cur, { hops: hops + 1, from: page }));
            say('直接導向場次列表頁...');
            await sleep(NAV_WAIT_MS);
            return;
          }
        } else {
          const r = page === 'game' ? actGame(c)
            : page === 'area' ? actArea(c)
            : page === 'ticket' ? actTicket(c) : false;

          if (r) {
            if (page === 'ticket') {
              bindCaptcha(() => $('#auto_cap').checked, say);
              state(Object.assign({}, cur, { from: 'ticket', until: Date.now() + RUN_WIN_MS }));
              setBusy(false);
              return say(`✅ 已選 ${r} 張並勾選同意！請輸入 4 碼驗證碼` + ($('#auto_cap').checked ? ' (輸滿自動送出)' : ''));
            }
            state(Object.assign({}, cur, { hops: hops + 1, from: page }));
            say(`已點擊，等待頁面跳轉... (第 ${hops + 1} 次)`);
            await sleep(NAV_WAIT_MS);
            return;
          }
        }
        await sleep(LOOP_MS);
      }

      if (id === runId) {
        const hint = { detail: '找不到「立即訂購」', game: '找不到可買場次', area: '目前票區皆已售完', ticket: '找不到可選張數' }[page];
        if (isPoll && Date.now() < cur.until) {
          const n = (cur.reloads || 0) + 1;
          state(Object.assign({}, cur, { reloads: n }));
          say(`${hint} → 重新整理刷票 (第 ${n} 次)...`);
          await sleep(RELOAD_MS);
          if (id === runId) location.reload();
          return;
        }
        say('逾時: ' + hint); finish();
      }
    }

    async function go(c) {
      const id = ++runId; setBusy(true);
      const target = new Date(c.time).getTime();
      while (id === runId && target > Date.now()) {
        const rem = target - Date.now();
        say(`倒數 ${fmtRemain(rem)} (請保持分頁在前景)`);
        if (rem > 50) await sleep(Math.min(rem - 30, 200));
      }
      if (id !== runId) return;
      state({ mode: 'running', until: Date.now() + RUN_WIN_MS });
      if (c.reload) return location.reload();
      await runPage(id, c);
    }

    const readCfg = () => {
      const quantity = Math.max(1, Math.min(10, parseInt($('#qty').value, 10) || 4));
      $('#qty').value = quantity;
      return {
        time: $('#time').value, gameMode: $('#game_sel').value || '__ANY__', gameCustom: $('#game_custom').value.trim(),
        presaleCode: $('#presale_code').value.trim(), areaMode: $('#area_sel').value || '__ANY__', areaCustom: $('#area_custom').value.trim(),
        quantity, companionNames: [$('#n2').value.trim(), $('#n3').value.trim(), $('#n4').value.trim()],
        reload: $('#f5').checked, autoCap: $('#auto_cap').checked
      };
    };

    const st = state(), running = st?.mode === 'running' && Date.now() < st.until, validT = saved.time && new Date(saved.time) > Date.now();
    $('#where').textContent = '目前頁面: ' + PAGE_NAME[getPage()];
    $('#time').value = (running || validT) ? (saved.time || defaultTime()) : defaultTime();
    $('#game_custom').value = saved.gameCustom; $('#presale_code').value = saved.presaleCode; $('#area_custom').value = saved.areaCustom;
    $('#qty').value = saved.quantity; $('#f5').checked = saved.reload !== false; $('#auto_cap').checked = saved.autoCap !== false;
    ['#n2', '#n3', '#n4'].forEach((s, i) => { $(s).value = (saved.companionNames || [])[i] || ''; });
    refreshGames(); refreshAreas();

    $('#game_sel').onchange = $('#area_sel').onchange = toggleSub;
    $('#re_game').onclick = () => { refreshGames(); say('已重新讀取場次'); };
    $('#re_area').onclick = () => { refreshAreas(); say('已重新讀取票區'); };
    $('#auto_cap').onchange = () => cfg(readCfg());
    $('#min').onclick = () => { const b = $('#body'); b.style.display = b.style.display === 'none' ? '' : 'none'; };
    $('#cancel').onclick = () => { runId++; finish(); say('已取消'); };
    $('#start').onclick = () => {
      tabClickedAt = 0;
      const c = readCfg(); if (!c.time) return say('請設定開賣時間');
      cfg(c);
      if (new Date(c.time) <= Date.now()) { setBusy(true); state({ mode: 'running', until: Date.now() + RUN_WIN_MS }); runPage(++runId, c); }
      else { state({ mode: 'armed' }); go(c); }
    };

    if (getPage() === 'ticket') bindCaptcha(() => $('#auto_cap').checked, say);
    setInterval(() => {
      if (!$('#game_sel').disabled && $('#game_sel').options.length <= 2 && listGames().length) refreshGames();
      if (!$('#area_sel').disabled && $('#area_sel').options.length <= 2 && listAreas().length) refreshAreas();
    }, 800);

    if (running) { setBusy(true); runPage(++runId, saved); }
    else if (st?.mode === 'armed' && validT) go(saved);
    else state(null);
  }

  initPanel();
  setInterval(initPanel, 800);
})();
