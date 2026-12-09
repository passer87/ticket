// ==UserScript==
// @name         遠大 Ticket Plus 定時購票面板
// @namespace    local.ticketplus.timed
// @version      4.9
// @description  支援票區一覽點擊與直接選張數雙模式、票區與場次下拉選單、避開身障席、選填購票序號、避開文化幣勾選同意並自動下一步
// @match        https://ticketplus.com.tw/*
// @match        https://*.ticketplus.com.tw/*
// @updateURL    https://raw.githubusercontent.com/passer87/ticket/main/%E9%81%A0%E5%A4%A7%20Ticket%20Plus%20%E5%AE%9A%E6%99%82%E8%B3%BC%E7%A5%A8%E9%9D%A2%E6%9D%BF.user.js
// @downloadURL  https://raw.githubusercontent.com/passer87/ticket/main/%E9%81%A0%E5%A4%A7%20Ticket%20Plus%20%E5%AE%9A%E6%99%82%E8%B3%BC%E7%A5%A8%E9%9D%A2%E6%9D%BF.user.js
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const CFG_KEY = 'tp_timed_cfg_v4', STATE_KEY = 'tp_timed_state_v4', HOST_ID = 'tp-shadow-host-v4';
  const RETRY_MS = 30000, PAGE_WAIT_MS = 3500, RELOAD_MS = 800, RUN_WIN_MS = 120000, LOOP_MS = 80;
  const MAX_HOPS = 15, MAX_VERIFY = 2;

  const SOLD_OUT = /已售完|售完|無票|暫無|剩餘\s*0(?!\d)|sold\s*out/i;
  const WHEELCHAIR = /身心障礙|身障|輪椅|陪同/i;
  const NEXT_RE = /^(下一步|確認張數|立即訂購|確認訂購|確認|結帳|送出)$/;
  const OK_RE = /^(確定|確認|是|OK|Confirm)$/i;
  const PRICE_RE = /(NT\$|NT\.|NTD|\$|＄)\s*\d|\d[\d,]*\s*元/;
  const CLICKABLE = 'button, .v-btn:not(a)';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const pad = (n) => String(n).padStart(2, '0');
  const qsa = (sel, root = document) => [...root.querySelectorAll(sel)];
  const visible = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));
  const isDisabled = (e) => !!(e.disabled || e.getAttribute('aria-disabled') === 'true' || /(^|\s)(v-btn--disabled|disabled)(\s|$)/.test(e.className || ''));
  const inNav = (e) => !!e.closest('header, nav, footer, [role="tablist"], [role="tab"], .v-tabs, .v-tab, .v-app-bar, .v-toolbar, #' + HOST_ID);
  const kws = (s) => (s || '').split(/[,，、;；]+/).map((x) => x.trim()).filter(Boolean);
  const matchAny = (text, list) => !list.length || list.some((k) => text.includes(k));
  const innermost = (list) => list.filter((c) => !list.some((o) => o !== c && c.contains(o)));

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

  const pageOf = () => {
    const p = location.pathname + location.hash;
    return p.includes('/activity/') ? 'activity' : (/\/(order\/|confirm|checkout)/.test(p) ? 'order' : 'home');
  };
  const PAGE_NAME = { activity: '活動場次頁', order: '選票區／確認頁', home: '首頁／其他頁面' };

  const origConfirm = window.confirm.bind(window);
  window.confirm = (msg) => {
    const st = state();
    return (st?.mode === 'running' && Date.now() < st.until) ? true : origConfirm(msg);
  };

  function clickModalOk() {
    for (const m of qsa('.v-dialog--active, .modal.in, .modal.show, [role="dialog"], .swal2-container').filter((e) => visible(e) && !e.closest('#' + HOST_ID))) {
      const ok = qsa('button, .v-btn, a', m).find((b) => visible(b) && !isDisabled(b) && OK_RE.test(norm(b.textContent || b.value)));
      if (ok) { ok.click(); return true; }
    }
    return false;
  }

  const sessionRows = () => qsa('.sesstion-item, .session-item').filter(visible);
  const plusButtons = () => innermost(qsa(CLICKABLE).filter((e) => visible(e) && !inNav(e) &&
    (e.querySelector('[class*="mdi-plus"]') || /^[+＋]$/.test(norm(e.textContent)) || /增加|plus|add/i.test(e.getAttribute('aria-label') || ''))));

  // 從價格標籤往上找「票區一覽」整列可點擊的外框（如：全區 熱賣中 NT.3,800）
  function zoneCards() {
    const cards = new Set();
    const leaves = qsa('div, span, p, td, li, a').filter((el) => visible(el) && !inNav(el) && el.children.length === 0 && PRICE_RE.test(norm(el.textContent)));
    for (const leaf of leaves) {
      let best = null;
      for (let cur = leaf.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
        if (inNav(cur) || cur.querySelector('input, select')) break;
        const t = norm(cur.textContent);
        if (t.length > 100) break;
        if ((t.match(/(NT\$|NT\.|NTD|\$|＄)\s*\d|\d[\d,]*\s*元/g) || []).length > 1) break;
        const r = cur.getBoundingClientRect();
        if (r.width >= 180 && r.height >= 28 && r.height <= 110) {
          best = cur;
          if (getComputedStyle(cur).cursor === 'pointer') break;
        }
      }
      if (best && !isDisabled(best)) cards.add(best);
    }
    return [...cards];
  }

  function listGames() {
    return [...new Set(sessionRows().map((r) => {
      const c = r.cloneNode(true);
      qsa('button, a, input', c).forEach((el) => el.remove());
      return norm(c.textContent).replace(/立即購買|尚未開賣|已售完|售完/g, '').trim();
    }).filter(Boolean))];
  }

  function areaRowText(b, kw, all) {
    for (let cur = b.parentElement; cur && cur !== document.body; cur = cur.parentElement) {
      if (all.filter((o) => cur.contains(o)).length > 1) return null;
      const t = norm(cur.textContent);
      if (t.length > 600) break;
      if (!kw.length && WHEELCHAIR.test(t)) return null;
      if (kw.length ? kw.some((k) => t.includes(k)) : PRICE_RE.test(t)) return t;
    }
    return null;
  }

  const cleanArea = (t) => norm(t).replace(/熱賣中|已售完|售完|剩餘\s*\d+|sold\s*out|[+＋-－]/gi, '').replace(/\s+/g, ' ').trim();

  function listAreas() {
    const all = plusButtons();
    const fromHdr = qsa('.v-expansion-panel-header').filter((e) => visible(e) && !inNav(e)).map((h) => cleanArea(h.textContent)).filter((t) => t && !WHEELCHAIR.test(t));
    const fromBtn = all.map((b) => areaRowText(b, [], all)).filter(Boolean).map(cleanArea).filter(Boolean);
    const fromZones = zoneCards().map((z) => cleanArea(z.textContent)).filter((t) => t && !WHEELCHAIR.test(t));
    return [...new Set([...fromHdr, ...fromBtn, ...fromZones])];
  }

  function actActivity(c) {
    const kList = c.gameMode === '__CUSTOM__' ? kws(c.gameCustom) : (c.gameMode && c.gameMode !== '__ANY__' ? [c.gameMode] : []);
    for (const row of sessionRows()) {
      const t = norm(row.textContent);
      if (SOLD_OUT.test(t) || !matchAny(t, kList)) continue;
      const btn = qsa('button.nextBtn, button, .v-btn', row).find((e) => visible(e) && norm(e.textContent) === '立即購買' && !isDisabled(e));
      if (btn) { btn.click(); return true; }
    }
    return false;
  }

  function actSelectZone(c) {
    const isAny = !c.areaMode || c.areaMode === '__ANY__';
    const kw = c.areaMode === '__CUSTOM__' ? kws(c.areaCustom) : (!isAny ? [c.areaMode] : []);
    for (const card of zoneCards()) {
      const t = norm(card.textContent);
      if (SOLD_OUT.test(t)) continue;
      if (!kw.length && WHEELCHAIR.test(t)) continue;
      if (matchAny(cleanArea(t), kw) || matchAny(t, kw)) {
        card.scrollIntoView({ block: 'center', behavior: 'instant' });
        card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return cleanArea(t);
      }
    }
    return null;
  }

  function actVerify(c) {
    const code = (c.presaleCode || '').trim();
    if (!code) return false;
    const inp = qsa('input[type="text"], input:not([type])').find((i) => {
      if (!visible(i) || inNav(i) || i.disabled || i.readOnly || i.value.trim() === code) return false;
      const hint = `${i.placeholder} ${i.name} ${i.id} ${norm((i.closest('.v-input, .row, .form-group, div') || {}).textContent)}`.toLowerCase();
      return /序號|驗證|優惠|邀請|資格|通關|密碼|promo|coupon|code|verify|answer/.test(hint);
    });
    if (!inp) return false;
    setInputVal(inp, code);
    const btn = qsa(CLICKABLE, inp.closest('.v-card, .row, form, .container, div') || document)
      .find((b) => visible(b) && !inNav(b) && !isDisabled(b) && /^(驗證|送出|確認|確定|套用|兌換|submit|verify)$/i.test(norm(b.textContent)));
    if (btn) { btn.click(); setTimeout(clickModalOk, 150); setTimeout(clickModalOk, 450); return true; }
    return false;
  }

  function checkAgree() {
    for (const el of qsa('input[type="checkbox"]')) {
      if (inNav(el) || el.checked) continue;
      let p = el.parentElement, txt = '';
      for (let i = 0; i < 4 && p && (txt = norm(p.textContent)).length <= 2; i++) p = p.parentElement;
      if (!txt.includes('文化幣') && /閱讀並同意|服務條款|隱私權/.test(txt)) { el.click(); return true; }
    }
    return false;
  }

  // ---------- 面板與流程 ----------
  let runId = 0;

  function initPanel() {
    if (!document.body || document.getElementById(HOST_ID)) return;
    const host = Object.assign(document.createElement('div'), { id: HOST_ID });
    host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        *{box-sizing:border-box;font-family:-apple-system,"Segoe UI","Microsoft JhengHei",sans-serif}
        .panel{--c:#2d9cdb;width:320px;max-height:92vh;overflow-y:auto;background:#fff;color:#222;border:2px solid var(--c);border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.3);font-size:13px}
        .head{display:flex;justify-content:space-between;align-items:center;padding:8px 12px;position:sticky;top:0;z-index:2;background:var(--c);color:#fff;border-radius:8px 8px 0 0;font-weight:bold;font-size:14px}
        .head button{background:none;border:0;color:#fff;cursor:pointer;font-size:16px;font-weight:bold}
        .body{padding:10px 12px 12px;display:flex;flex-direction:column;gap:7px}
        label{display:flex;flex-direction:column;gap:3px;font-size:12px;color:#555}
        input,select{font-size:13px;padding:5px 6px;border:1px solid #bbb;border-radius:6px;color:#222;background:#fff}
        .row{display:flex;gap:5px}.row select{flex:1;min-width:0;text-overflow:ellipsis}.row button{padding:4px 9px;border-radius:6px;border:1px solid #bbb;background:#f3f3f3;cursor:pointer}
        .sub{margin-top:3px;display:none}
        .chk{flex-direction:row;align-items:center;gap:6px;font-size:13px;color:#222;cursor:pointer}.chk input{width:15px;height:15px;accent-color:var(--c)}
        .btns{display:flex;gap:8px;margin-top:2px}.btns button{flex:1;padding:7px;border-radius:6px;border:1px solid #bbb;background:#f3f3f3;cursor:pointer;font-size:14px;font-weight:bold}
        .btns .pri{background:var(--c);border-color:var(--c);color:#fff}
        button:disabled,input:disabled,select:disabled{opacity:.5;cursor:not-allowed}
        #status{font-size:12px;color:#333;background:#f6f6f6;border-radius:6px;padding:6px 8px;min-height:32px;word-break:break-all}#where{font-size:11px;color:#888}
      </style>
      <div class="panel">
        <div class="head"><span>遠大定時購票 v4.9</span><button id="min">—</button></div>
        <div class="body" id="body">
          <div id="where"></div>
          <label>開賣時間 (設過去時間=立即執行)<input id="time" type="datetime-local" step="1"></label>
          <label>場次選擇<span class="row"><select id="game_sel"></select><button id="re_game">↻</button></span><input id="game_custom" class="sub" placeholder="場次關鍵字，逗號分隔"></label>
          <label>購票序號 / 驗證碼 (選填)<input id="presale_code" placeholder="無序號請留空"></label>
          <label>票區／票種選擇<span class="row"><select id="area_sel"></select><button id="re_area">↻</button></span><input id="area_custom" class="sub" placeholder="票區關鍵字，逗號分隔"></label>
          <label>張數 (預設 4 張)<input id="qty" type="number" min="1" max="10" value="4"></label>
          <label class="chk"><input id="f5" type="checkbox"> 到時間先 F5 重新整理</label>
          <label class="chk"><input id="auto_next" type="checkbox" checked> 自動勾選同意並按「下一步」</label>
          <div class="btns"><button id="start" class="pri">開始</button><button id="cancel">取消</button></div>
          <div id="status">尚未開始</div>
        </div>
      </div>`;
    document.body.appendChild(host);

    const $ = (s) => root.querySelector(s);
    const say = (t) => { $('#status').textContent = t; };
    const LOCK_IDS = ['#time', '#game_sel', '#game_custom', '#re_game', '#presale_code', '#area_sel', '#area_custom', '#re_area', '#qty', '#f5', '#start'];
    const setBusy = (b) => LOCK_IDS.forEach((s) => { $(s).disabled = b; });
    const finish = () => { state(null); setBusy(false); };

    const saved = Object.assign({ time: '', gameMode: '__ANY__', gameCustom: '', presaleCode: '', areaMode: '__ANY__', areaCustom: '', quantity: 4, reload: false, autoNext: true }, cfg());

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

    async function runLoop(id, c) {
      const st0 = state() || { mode: 'running', until: Date.now() + RUN_WIN_MS };
      let { hops = 0, reloads = 0, verifyTries = 0 } = st0;
      let curPg = null, since = Date.now(), clicks = 0, expanded = false, s1 = false, s2 = false;
      say('執行中...');

      while (id === runId) {
        const pg = pageOf();
        $('#where').textContent = '目前頁面: ' + PAGE_NAME[pg];
        if (pg !== curPg) { curPg = pg; since = Date.now(); clicks = 0; expanded = s1 = s2 = false; }
        const elapsed = Date.now() - since;

        if (pg === 'home') {
          if (elapsed > 3000) { say('目前在首頁，請點進活動頁後再按開始'); return finish(); }
          await sleep(100); continue;
        }

        if (pg === 'activity') {
          if (hops >= MAX_HOPS) { say(`已停止: 點擊超過 ${MAX_HOPS} 次`); return finish(); }
          if (actActivity(c)) {
            state(Object.assign({}, st0, { hops: ++hops, reloads, verifyTries }));
            say(`已點「立即購買」(第 ${hops} 次)...`);
            await sleep(1200); since = Date.now(); continue;
          }
          if (elapsed > PAGE_WAIT_MS) {
            if (Date.now() < st0.until && c.reload) {
              state(Object.assign({}, st0, { hops, reloads: ++reloads, verifyTries }));
              say(`重新整理 (第 ${reloads} 次)...`);
              await sleep(RELOAD_MS);
              if (id === runId) location.reload();
              return;
            }
            if (Date.now() >= st0.until) { say('逾時: 找不到可買場次'); return finish(); }
          }
        } else if (pg === 'order') {
          if (c.presaleCode && verifyTries < MAX_VERIFY && actVerify(c)) {
            state(Object.assign({}, st0, { hops, reloads, verifyTries: ++verifyTries }));
            say(`已送出序號驗證 (第 ${verifyTries} 次)...`);
            await sleep(600); continue;
          }

          const plusList = plusButtons();
          const zones = !plusList.length ? zoneCards() : [];

          // 模式 A：頁面為「票區一覽」，點擊有票票區方框
          if (!plusList.length && zones.length) {
            const picked = actSelectZone(c);
            if (picked) {
              say(`已點擊票區：${picked}...`);
              await sleep(350);
              continue;
            }
          }

          // 模式 B：選張數頁面，有 + 按鈕可點擊
          if (clicks < c.quantity && plusList.length) {
            const isAny = !c.areaMode || c.areaMode === '__ANY__';
            const kw = c.areaMode === '__CUSTOM__' ? kws(c.areaCustom) : (!isAny ? [c.areaMode] : []);
            const plus = plusList.find((b) => { const t = areaRowText(b, kw, plusList); return t !== null && !SOLD_OUT.test(t) && !isDisabled(b); }) || (!kw.length && plusList.find((b) => !isDisabled(b)));
            if (plus) { plus.click(); say(`已按 + (${++clicks}/${c.quantity})`); await sleep(160); }
            else if (!expanded && elapsed > 300) {
              const hdr = qsa('.v-expansion-panel-header').find((h) => visible(h) && !inNav(h) && !SOLD_OUT.test(h.textContent) && !(isAny && WHEELCHAIR.test(h.textContent)) && (!kw.length || kw.some((k) => h.textContent.includes(k))) && h.getAttribute('aria-expanded') !== 'true');
              if (hdr) { hdr.click(); expanded = true; await sleep(250); }
            }
          } else if (clicks >= c.quantity || (!plusList.length && !zones.length)) {
            if (checkAgree()) { say('已打勾閱讀並同意...'); await sleep(200); continue; }
            if (!$('#auto_next').checked) { say('已完成選擇，請手動按下一步'); return finish(); }

            const next = qsa(CLICKABLE).find((e) => visible(e) && !inNav(e) && NEXT_RE.test(norm(e.textContent)) && !isDisabled(e));
            if (next && !s1 && plusList.length) {
              s1 = true; next.click(); setTimeout(clickModalOk, 200);
              say('已按選票頁「下一步」...'); since = Date.now(); await sleep(800); continue;
            }
            if (next && !s2 && !plusList.length) {
              s2 = true; next.click(); setTimeout(clickModalOk, 200);
              say('🎉 已成功保留票券！請慢慢填寫資料完成結帳'); return finish();
            }
          }
          if (elapsed > RETRY_MS) { say('結束: 等待逾時或已完成'); return finish(); }
        }
        await sleep(LOOP_MS);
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
      if (c.reload && pageOf() === 'activity') return location.reload();
      await runLoop(id, c);
    }

    const readCfg = () => {
      const quantity = Math.max(1, Math.min(10, parseInt($('#qty').value, 10) || 4));
      $('#qty').value = quantity;
      return {
        time: $('#time').value, gameMode: $('#game_sel').value || '__ANY__', gameCustom: $('#game_custom').value.trim(),
        presaleCode: $('#presale_code').value.trim(), areaMode: $('#area_sel').value || '__ANY__', areaCustom: $('#area_custom').value.trim(),
        quantity, reload: $('#f5').checked, autoNext: $('#auto_next').checked
      };
    };

    const st = state(), running = st?.mode === 'running' && Date.now() < st.until, validT = saved.time && new Date(saved.time) > Date.now();
    $('#where').textContent = '目前頁面: ' + PAGE_NAME[pageOf()];
    $('#time').value = (running || validT) ? (saved.time || defaultTime()) : defaultTime();
    $('#game_custom').value = saved.gameCustom; $('#presale_code').value = saved.presaleCode; $('#area_custom').value = saved.areaCustom;
    $('#qty').value = saved.quantity; $('#f5').checked = !!saved.reload; $('#auto_next').checked = saved.autoNext !== false;
    refreshGames(); refreshAreas();

    $('#game_sel').onchange = $('#area_sel').onchange = toggleSub;
    $('#re_game').onclick = () => { refreshGames(); say('已重新讀取場次'); };
    $('#re_area').onclick = () => { refreshAreas(); say('已重新讀取票區'); };
    $('#auto_next').onchange = () => cfg(readCfg());
    $('#min').onclick = () => { const b = $('#body'); b.style.display = b.style.display === 'none' ? '' : 'none'; };
    $('#cancel').onclick = () => { runId++; finish(); say('已取消'); };
    $('#start').onclick = () => {
      if (pageOf() === 'home') return say('⚠️ 請先點進「活動頁」再按開始');
      const c = readCfg(); if (!c.time) return say('請設定開賣時間');
      cfg(c);
      if (new Date(c.time) <= Date.now()) { setBusy(true); state({ mode: 'running', until: Date.now() + RUN_WIN_MS }); runLoop(++runId, c); }
      else { state({ mode: 'armed' }); go(c); }
    };

    setInterval(() => {
      $('#where').textContent = '目前頁面: ' + PAGE_NAME[pageOf()];
      if (!$('#game_sel').disabled && $('#game_sel').options.length <= 2 && listGames().length) refreshGames();
      if (!$('#area_sel').disabled && $('#area_sel').options.length <= 2 && listAreas().length) refreshAreas();
    }, 800);

    if (running) { setBusy(true); runLoop(++runId, saved); }
    else if (st?.mode === 'armed' && validT) go(saved);
    else state(null);
  }

  setTimeout(() => { initPanel(); setInterval(initPanel, 800); }, 1000);
})();
