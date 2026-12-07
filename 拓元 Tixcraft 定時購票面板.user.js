// ==UserScript==
// @name         拓元 Tixcraft 定時購票面板
// @namespace    local.tixcraft.timed
// @version      3.2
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

  const RETRY_SECONDS = 15;          // 每個頁面找不到目標時最多重試幾秒
  const RUN_WINDOW_MS = 120 * 1000;  // 到時間後, 這段時間內換頁會自動繼續
  const MAX_HOPS = 20;               // 自動換頁上限 (防止無限跳轉)
  const MAX_VERIFY_TRIES = 2;        // 購票序號最多自動送出次數 (防止無效序號無限重試)
  const BOUNCE_DELAY_MS = 1200;      // 被導回同一頁時的緩衝時間 (毫秒)
  const PAGE_WAIT_SECONDS = 2;       // 活動頁/場次頁找不到按鈕時先等幾秒再重整
  const RELOAD_DELAY_MS = 700;       // 重新整理前的間隔 (避免刷太快被擋)
  const LOOP_DELAY_MS = 80;          // 穩定巡檢間隔 (毫秒)
  const CFG_KEY = 'tx_timed_cfg_v2';
  const STATE_KEY = 'tx_timed_state_v2';
  const HOST_ID = 'tx-shadow-host-v2';

  const SOLD_OUT = /已售完|售完|無票|暫無|sold\s*out/i;
  const WHEELCHAIR = /身心障礙|身障|輪椅|陪同/i;
  const BUY_TEXT = /立即訂購/;
  const CONFIRM_BTN_TEXT = /^(確定|確認|是|OK|Confirm)$/i;

  // ---------- 小工具 ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const pad = (n) => String(n).padStart(2, '0');
  const toLocalInput = (d) =>
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

  function defaultTime() {
    const d = new Date();
    d.setHours(12, 0, 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return toLocalInput(d);
  }

  const loadCfg = () => { try { return JSON.parse(localStorage.getItem(CFG_KEY) || '{}') || {}; } catch (e) { return {}; } };
  const saveCfg = (c) => { try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch (e) {} };
  const getState = () => { try { return JSON.parse(sessionStorage.getItem(STATE_KEY) || 'null'); } catch (e) { return null; } };
  const setState = (s) => { try { sessionStorage.setItem(STATE_KEY, JSON.stringify(s)); } catch (e) {} };
  const clearState = () => { try { sessionStorage.removeItem(STATE_KEY); } catch (e) {} };

  function fmtRemain(ms) {
    const s = Math.ceil(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? h + ':' + pad(m) : m) + ':' + pad(sec);
  }

  const kws = (s) => (s || '').split(/[,，、;；]+/).map((x) => x.trim()).filter(Boolean);
  const matchAny = (text, list) => !list.length || list.some((k) => text.includes(k));
  const visible = (e) => !!(e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length));

  // ---------- 判斷目前所在頁面 ----------
  const path = location.pathname;
  const page = path.startsWith('/ticket/ticket/') ? 'ticket'
    : path.startsWith('/ticket/area/') ? 'area'
    : path.startsWith('/ticket/verify/') ? 'verify'
    : path.startsWith('/ticket/checkout') || path.startsWith('/ticket/order') ? 'checkout'
    : path.startsWith('/activity/game/') ? 'game'
    : path.startsWith('/activity/detail/') ? 'detail'
    : 'other';

  const PAGE_NAME = {
    ticket: '選張數頁',
    area: '選票區頁',
    verify: '序號/驗證頁',
    checkout: '結帳頁',
    game: '場次頁',
    detail: '活動介紹頁',
    other: '其他頁面'
  };

  // ---------- 攔截原生 confirm() 彈窗 (僅在搶票執行中自動按確定) ----------
  const origConfirm = window.confirm.bind(window);
  window.confirm = function (msg) {
    const st = getState();
    if (st && st.mode === 'running' && Date.now() < st.until) {
      return true;
    }
    return origConfirm(msg);
  };

  function dismissCookieBanner() {
    const btn = document.querySelector('#onetrust-accept-btn-handler, .cookie-accept');
    if (btn && visible(btn)) btn.click();
  }

  function goOrClick(el) {
    const dh = el.getAttribute && el.getAttribute('data-href');
    if (dh) location.href = new URL(dh, location.href).href;
    else el.click();
  }

  // ---------- 自動掃描頁面上的「場次」與「票區/票種」 ----------
  function getGameButtons() {
    let btns = [...document.querySelectorAll('[data-href*="/ticket/area/"], a[href*="/ticket/area/"], [data-href*="/ticket/verify/"], a[href*="/ticket/verify/"]')];
    if (!btns.length) {
      btns = [...document.querySelectorAll('a, button, [data-href], input[type=button], input[type=submit]')]
        .filter((e) => visible(e) && BUY_TEXT.test(norm(e.textContent || e.value)));
    }
    return btns;
  }

  function cleanGameLabel(row) {
    const clone = row.cloneNode(true);
    clone.querySelectorAll('button, a, input').forEach((el) => el.remove());
    return norm(clone.textContent);
  }

  function listGames() {
    const names = [];
    const rows = [...document.querySelectorAll('#gameList tbody tr, .gridc tbody tr')];
    rows.forEach((r) => {
      const t = cleanGameLabel(r);
      if (t) names.push(t);
    });
    if (!names.length) {
      getGameButtons().forEach((b) => {
        const row = b.closest('tr, li') || b.parentElement;
        const t = row ? cleanGameLabel(row) : norm(b.textContent);
        if (t) names.push(t);
      });
    }
    return [...new Set(names)];
  }

  function getAreaLinks() {
    return [...new Set(document.querySelectorAll(
      '.zone a, .area-list a, ul.area-list li a, a[id^="group_"]'
    ))];
  }

  function cleanAreaName(rawText) {
    return norm(rawText)
      .replace(/熱賣中|已售完|售完|剩餘\s*\d+|sold\s*out/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function listAreas() {
    const names = [];
    getAreaLinks().forEach((a) => {
      const clean = cleanAreaName(a.textContent);
      if (clean) names.push(clean);
    });
    return [...new Set(names)];
  }

  // ---------- 自動填入第 2~4 張同行者姓名 (略過已自動帶入的會員姓名) ----------
  function fillCompanionNames(c) {
    const names = (c.companionNames || []).map((n) => n.trim()).filter(Boolean);
    if (!names.length) return 0;

    const emptyNameInputs = [...document.querySelectorAll('input[type="text"], input:not([type])')]
      .filter((inp) => {
        if (!visible(inp) || inp.disabled || inp.readOnly) return false;
        if (inp.value.trim() !== '') return false;

        const idName = ((inp.id || '') + ' ' + (inp.name || '') + ' ' + (inp.placeholder || '')).toLowerCase();
        if (/verify|captcha|checkcode|promo|coupon|code|phone|tel|email|idcard|identity/.test(idName)) return false;

        const labelText = norm((inp.closest('tr, .form-group, .row, li, div') || {}).textContent || '');
        return /name|姓名|持票人|購買人/.test(idName) || /姓名|持票人|購買人/.test(labelText);
      });

    let filled = 0;
    emptyNameInputs.forEach((inp, idx) => {
      if (names[idx]) {
        inp.value = names[idx];
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        filled++;
      }
    });
    return filled;
  }

  // ---------- 各頁面自動化動作 ----------
  function actDetail() {
    const evId = path.split('/')[3] || '';
    const a = (evId && document.querySelector('a[href*="/activity/game/' + evId + '"]')) ||
      document.querySelector('a[href*="/activity/game/"]');
    if (a) {
      goOrClick(a);
      return true;
    }
    const buyTab = document.querySelector('li.buy a, a[href="#gameList"]');
    if (buyTab && visible(buyTab)) {
      buyTab.click();
      return false;
    }
    return false;
  }

  function actGame(c) {
    const targetList = c.gameMode === '__CUSTOM__'
      ? kws(c.gameCustom)
      : (c.gameMode && c.gameMode !== '__ANY__' ? [c.gameMode] : []);

    const btns = getGameButtons();
    for (const b of btns) {
      const row = b.closest('tr') || b.closest('li') || b.parentElement;
      const text = norm(row ? row.textContent : b.textContent);
      if (SOLD_OUT.test(text)) continue;
      if (matchAny(text, targetList)) {
        goOrClick(b);
        return true;
      }
    }
    return false;
  }

  // 偵測並點擊網頁內跳出的自訂確認彈窗按鈕 (Modal / SweetAlert 等)
  function clickCustomConfirmModal() {
    const modalSelectors = '.modal.in, .modal.show, [role="dialog"], .swal2-container, .bootbox';
    const modals = [...document.querySelectorAll(modalSelectors)].filter(visible);
    for (const m of modals) {
      const btns = [...m.querySelectorAll('button, a, input[type="button"], input[type="submit"]')].filter(visible);
      const okBtn = btns.find((b) => CONFIRM_BTN_TEXT.test(norm(b.textContent || b.value)));
      if (okBtn && !okBtn.disabled) {
        okBtn.click();
        return true;
      }
    }
    return false;
  }

  // 購票序號 / 驗證問題頁自動填寫與送出
  function actVerify(c) {
    const codeStr = (c.presaleCode || '').trim();
    const inp = document.querySelector('input[name="checkCode"], #checkCode, form input[type="text"]');
    if (!inp || !visible(inp)) return false;

    if (!codeStr) return false;

    inp.focus();
    inp.value = codeStr;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));

    const form = inp.closest('form') || document;
    const submitBtn = form.querySelector('button[type="submit"], input[type="submit"], button.btn-primary, button.btn-green');
    if (submitBtn && !submitBtn.disabled) {
      submitBtn.click();
    } else if (inp.form) {
      inp.form.submit();
    } else {
      return false;
    }

    setTimeout(clickCustomConfirmModal, 120);
    setTimeout(clickCustomConfirmModal, 400);
    return true;
  }

  function actArea(c) {
    const isAny = !c.areaMode || c.areaMode === '__ANY__';
    const targetList = c.areaMode === '__CUSTOM__'
      ? kws(c.areaCustom)
      : (!isAny ? [c.areaMode] : []);

    const links = getAreaLinks();
    for (const a of links) {
      const rawText = norm(a.textContent);
      if (!rawText || SOLD_OUT.test(rawText)) continue;
      if (isAny && WHEELCHAIR.test(rawText)) continue;

      const cleanText = cleanAreaName(rawText);
      if (matchAny(cleanText, targetList) || matchAny(rawText, targetList)) {
        a.click();
        return true;
      }
    }
    return false;
  }

  let captchaBound = false;
  function bindAutoCaptchaSubmit(autoSubmitEnabled, sayFn) {
    const code = document.querySelector('#TicketForm_verifyCode');
    if (!code || captchaBound) return;
    captchaBound = true;
    let submitted = false;

    code.addEventListener('input', () => {
      if (submitted || !autoSubmitEnabled()) return;
      const val = code.value.trim();
      if (/^[a-zA-Z0-9]{4}$/.test(val)) {
        const agree = document.querySelector('#TicketForm_agree');
        if (agree && !agree.checked) agree.click();
        const submitBtn = document.querySelector('#form-ticket-ticket button[type="submit"], button[type="submit"].btn-primary, button.btn-green, button[type="submit"]');
        if (submitBtn && !submitBtn.disabled) {
          submitted = true;
          sayFn('驗證碼已滿 4 碼，自動送出確認張數！');
          setTimeout(() => submitBtn.click(), 50);
          setTimeout(() => { submitted = false; }, 2500);
        }
      }
    });
  }

  function actTicket(c) {
    const sel = [...document.querySelectorAll(
      'select[id^="TicketForm_ticketPrice"], select[name^="TicketForm[ticketPrice]"]'
    )].find((s) => !s.disabled);
    if (!sel) return false;

    const nums = [...sel.options].map((o) => parseInt(o.value, 10)).filter((n) => !isNaN(n));
    const max = nums.length ? Math.max(...nums) : 0;
    const n = Math.min(c.quantity, max);
    if (n < 1) return false;

    sel.value = String(n);
    sel.dispatchEvent(new Event('change', { bubbles: true }));

    setTimeout(() => fillCompanionNames(c), 120);

    const agree = document.querySelector('#TicketForm_agree');
    if (agree && !agree.checked) {
      agree.click();
      agree.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const code = document.querySelector('#TicketForm_verifyCode');
    if (code) {
      code.scrollIntoView({ block: 'center', behavior: 'instant' });
      code.focus();
    }
    return n;
  }

  // ---------- 面板 (Shadow DOM) ----------
  let runId = 0;

  function initPanel() {
    if (!document.body || document.getElementById(HOST_ID)) return;

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", "Microsoft JhengHei", sans-serif; }
        .panel { width: 320px; max-height: 92vh; overflow-y: auto; background: #fff; color: #222; border: 2px solid #c53030; border-radius: 10px;
                 box-shadow: 0 6px 20px rgba(0,0,0,.3); font-size: 13px; }
        .head { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; position: sticky; top: 0; z-index: 2;
                background: #c53030; color: #fff; border-radius: 8px 8px 0 0; font-weight: bold; font-size: 14px; }
        .head button { background: transparent; border: 0; color: #fff; cursor: pointer; font-size: 16px; font-weight: bold; }
        .body { padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 7px; }
        label { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: #555; }
        input, select { font-size: 13px; padding: 5px 6px; border: 1px solid #bbb; border-radius: 6px; color: #222; background: #fff; }
        .row { display: flex; gap: 5px; }
        .row select { flex: 1; min-width: 0; text-overflow: ellipsis; }
        .row button { padding: 4px 9px; border-radius: 6px; border: 1px solid #bbb; background: #f3f3f3; cursor: pointer; font-size: 14px; }
        .sub-inp { margin-top: 3px; display: none; }
        .names-grid { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 4px; }
        .names-grid input { width: 100%; font-size: 12px; padding: 4px 5px; }
        .chk { flex-direction: row; align-items: center; gap: 6px; font-size: 13px; color: #222; cursor: pointer; }
        .chk input { width: 15px; height: 15px; accent-color: #c53030; }
        .btns { display: flex; gap: 8px; margin-top: 2px; }
        .btns button { flex: 1; padding: 7px 10px; border-radius: 6px; border: 1px solid #bbb; background: #f3f3f3; cursor: pointer; font-size: 14px; font-weight: bold; }
        .btns .primary { background: #c53030; border-color: #c53030; color: #fff; }
        button:disabled, input:disabled, select:disabled { opacity: .5; cursor: not-allowed; }
        #status { font-size: 12px; color: #333; background: #f6f6f6; border-radius: 6px; padding: 6px 8px; min-height: 32px; word-break: break-all; }
        #where { font-size: 11px; color: #888; }
      </style>
      <div class="panel">
        <div class="head"><span>拓元定時購票 v2.9</span><button id="min" title="收合/展開">—</button></div>
        <div class="body" id="body">
          <div id="where"></div>
          <label>開賣時間 (設過去時間=按開始立即執行)
            <input id="time" type="datetime-local" step="1">
          </label>
          <label>場次選擇 (從場次頁自動讀取)
            <span class="row">
              <select id="game_sel"></select>
              <button id="reload_game" title="重新讀取場次">↻</button>
            </span>
            <input id="game_custom" class="sub-inp" type="text" placeholder="輸入場次關鍵字，可用逗號分隔 (例: 11/14)">
          </label>
          <label>購票序號 (選填，無序號頁面自動跳過)
            <input id="presale_code" type="text" placeholder="若該場次需輸入序號請填寫，否則留空">
          </label>
          <label>票區／票種選擇 (從選票區頁自動讀取)
            <span class="row">
              <select id="area_sel"></select>
              <button id="reload_area" title="重新讀取票區">↻</button>
            </span>
            <input id="area_custom" class="sub-inp" type="text" placeholder="輸入票區關鍵字，可用逗號分隔 (例: 紅1,紅2,搖滾)">
          </label>
          <label>張數 (預設 4 張)
            <input id="qty" type="number" min="1" max="10" value="4">
          </label>
          <label>同行者姓名 (第 1 張自動帶入會員，此處填第 2~4 張)
            <div class="names-grid">
              <input id="name_2" type="text" placeholder="第2張姓名">
              <input id="name_3" type="text" placeholder="第3張姓名">
              <input id="name_4" type="text" placeholder="第4張姓名">
            </div>
          </label>
          <label class="chk"><input id="f5" type="checkbox" checked> 到時間先 F5 重新整理</label>
          <label class="chk"><input id="auto_cap" type="checkbox" checked> 驗證碼輸滿 4 碼自動按「確認張數」</label>
          <div class="btns">
            <button id="start" class="primary">開始</button>
            <button id="cancel">取消</button>
          </div>
          <div id="status">尚未開始</div>
        </div>
      </div>`;
    document.body.appendChild(host);

    const $ = (sel) => root.querySelector(sel);
    const say = (t) => { $('#status').textContent = t; };
    const setBusy = (busy) => {
      ['#time', '#game_sel', '#game_custom', '#reload_game', '#presale_code', '#area_sel', '#area_custom', '#reload_area', '#qty', '#name_2', '#name_3', '#name_4', '#f5', '#start']
        .forEach((s) => { const el = $(s); if (el) el.disabled = busy; });
    };

    const saved = Object.assign({
      time: '',
      gameMode: '__ANY__',
      gameCustom: '',
      presaleCode: '',
      areaMode: '__ANY__',
      areaCustom: '',
      quantity: 4,
      companionNames: ['', '', ''],
      reload: true,
      autoCap: true
    }, loadCfg());

    function toggleCustomInputs() {
      $('#game_custom').style.display = $('#game_sel').value === '__CUSTOM__' ? 'block' : 'none';
      $('#area_custom').style.display = $('#area_sel').value === '__CUSTOM__' ? 'block' : 'none';
    }

    function populateSelect(selEl, items, currentVal, anyLabel) {
      const want = selEl.value || currentVal || '__ANY__';
      const unique = [...new Set(items)];
      if (want && want !== '__ANY__' && want !== '__CUSTOM__' && !unique.includes(want)) {
        unique.push(want);
      }

      selEl.innerHTML = '';
      const optAny = document.createElement('option');
      optAny.value = '__ANY__';
      optAny.textContent = anyLabel;
      selEl.appendChild(optAny);

      unique.forEach((name) => {
        const o = document.createElement('option');
        o.value = name;
        o.textContent = name;
        selEl.appendChild(o);
      });

      const optCustom = document.createElement('option');
      optCustom.value = '__CUSTOM__';
      optCustom.textContent = '✏️ 手動輸入關鍵字 (開賣前預填)';
      selEl.appendChild(optCustom);

      selEl.value = (want === '__ANY__' || want === '__CUSTOM__' || unique.includes(want)) ? want : '__ANY__';
      toggleCustomInputs();
    }

    function refreshGames() {
      populateSelect($('#game_sel'), listGames(), saved.gameMode, '⚡ 自動選第一個可買場次');
    }

    function refreshAreas() {
      populateSelect($('#area_sel'), listAreas(), saved.areaMode, '⚡ 自動選第一個有票票區 (避開身障)');
    }

    function finish() {
      clearState();
      setBusy(false);
    }

    async function countdown(id, targetTs) {
      while (id === runId) {
        const remain = targetTs - Date.now();
        if (remain <= 0) return true;
        say('倒數 ' + fmtRemain(remain) + ' (請保持此分頁在前景)');
        if (remain > 50) await sleep(Math.min(remain - 30, 200));
      }
      return false;
    }

    async function runPage(id, c) {
      dismissCookieBanner();

      if (page === 'checkout') {
        const filledCount = fillCompanionNames(c);
        say(filledCount > 0
          ? `🎉 已進入結帳頁並自動填入 ${filledCount} 位同行者姓名，請完成付款！`
          : '🎉 已進入結帳流程，請完成付款！');
        finish();
        return;
      }

      const cur = getState() || { mode: 'running', until: Date.now() + RUN_WINDOW_MS };
      const hops = cur.hops || 0;

      // 購票序號 / 驗證問題頁處理
      if (page === 'verify') {
        const codeStr = (c.presaleCode || '').trim();
        const verifyTries = cur.verifyTries || 0;

        if (!codeStr) {
          const inp = document.querySelector('input[name="checkCode"], #checkCode, form input[type="text"]');
          if (inp) inp.focus();
          say('⏸️ 目前在「序號/驗證頁」且未填寫序號，請手動輸入送出（送出後會自動接力）');
          setBusy(false);
          return;
        }

        if (verifyTries >= MAX_VERIFY_TRIES) {
          const inp = document.querySelector('input[name="checkCode"], #checkCode, form input[type="text"]');
          if (inp) inp.focus();
          say('⚠️ 序號已自動送出 ' + verifyTries + ' 次仍未通過，請確認序號是否正確並手動送出');
          setBusy(false);
          return;
        }

        say('正在自動填入購票序號並送出 (第 ' + (verifyTries + 1) + ' 次)...');
        const ok = actVerify(c);
        if (ok) {
          setState(Object.assign({}, cur, {
            hops: hops + 1,
            from: 'verify',
            verifyTries: verifyTries + 1
          }));
          return;
        } else {
          say('⚠️ 找不到序號輸入框，請手動輸入送出（送出後會自動接力）');
          setBusy(false);
          return;
        }
      }

      if (page === 'other') {
        say('目前在「其他頁面」，請前往活動頁或場次頁，進頁後會自動接力');
        return;
      }

      if (hops >= MAX_HOPS) {
        say('已停止: 自動跳轉超過 ' + MAX_HOPS + ' 次 (可能尚未開賣而被導回)');
        finish();
        return;
      }

      if (cur.from === page && page !== 'ticket') {
        say('被導回' + PAGE_NAME[page] + ' (第 ' + hops + ' 次)，' + (BOUNCE_DELAY_MS / 1000) + ' 秒後重試...');
        await sleep(BOUNCE_DELAY_MS);
        if (id !== runId) return;
      }

      const pollPage = page === 'detail' || page === 'game';
      const deadline = Date.now() + (pollPage ? PAGE_WAIT_SECONDS : RETRY_SECONDS) * 1000;
      say('執行中 (' + PAGE_NAME[page] + ')...');

      while (id === runId && Date.now() < deadline) {
        let r = false;
        if (page === 'detail') r = actGame(c) || actDetail();
        else if (page === 'game') r = actGame(c);
        else if (page === 'area') r = actArea(c);
        else if (page === 'ticket') r = actTicket(c);

        if (r) {
          if (page === 'ticket') {
            bindAutoCaptchaSubmit(() => $('#auto_cap').checked, say);
            setState(Object.assign({}, cur, { from: 'ticket', until: Date.now() + RUN_WINDOW_MS }));
            setBusy(false);
            say('✅ 已選 ' + r + ' 張並勾選同意！請輸入 4 碼驗證碼' + ($('#auto_cap').checked ? ' (輸滿自動送出)' : ''));
            return;
          }
          setState(Object.assign({}, cur, { hops: hops + 1, from: page }));
          say('已點擊，前往下一頁... (第 ' + (hops + 1) + ' 次跳轉)');
          await sleep(1200);
        } else {
          await sleep(LOOP_DELAY_MS);
        }
      }

      if (id === runId) {
        const hint = {
          detail: '找不到「立即訂購」',
          game: '找不到符合的可買場次',
          area: '找不到符合的有票票區',
          ticket: '找不到可選張數 (可能已售完)'
        }[page];

        if (pollPage && Date.now() < cur.until) {
          const n = (cur.reloads || 0) + 1;
          setState(Object.assign({}, cur, { reloads: n }));
          say(hint + ' → 重新整理重試 (第 ' + n + ' 次)...');
          await sleep(RELOAD_DELAY_MS);
          if (id !== runId) return;
          location.reload();
          return;
        }
        say('逾時: ' + hint);
        finish();
      }
    }

    async function go(c) {
      const id = ++runId;
      setBusy(true);
      const ok = await countdown(id, new Date(c.time).getTime());
      if (!ok) return;
      setState({ mode: 'running', until: Date.now() + RUN_WINDOW_MS });
      if (c.reload) {
        location.reload();
        return;
      }
      await runPage(id, c);
    }

    function readFormCfg() {
      const qty = Math.max(1, Math.min(10, parseInt($('#qty').value, 10) || 4));
      $('#qty').value = qty;
      return {
        time: $('#time').value,
        gameMode: $('#game_sel').value || '__ANY__',
        gameCustom: $('#game_custom').value.trim(),
        presaleCode: $('#presale_code').value.trim(),
        areaMode: $('#area_sel').value || '__ANY__',
        areaCustom: $('#area_custom').value.trim(),
        quantity: qty,
        companionNames: [
          $('#name_2').value.trim(),
          $('#name_3').value.trim(),
          $('#name_4').value.trim()
        ],
        reload: $('#f5').checked,
        autoCap: $('#auto_cap').checked
      };
    }

    function start() {
      const c = readFormCfg();
      if (!c.time) return say('請設定開賣時間');
      saveCfg(c);

      if (new Date(c.time).getTime() <= Date.now()) {
        const id = ++runId;
        setBusy(true);
        setState({ mode: 'running', until: Date.now() + RUN_WINDOW_MS });
        runPage(id, c);
        return;
      }

      setState({ mode: 'armed' });
      go(c);
    }

    function cancel() {
      runId++;
      finish();
      say('已取消');
    }

    // ---------- 初始化介面與事件 ----------
    const state = getState();
    const running = state && state.mode === 'running' && Date.now() < state.until;
    const timeStillValid = saved.time && new Date(saved.time).getTime() > Date.now();
    const cNames = Array.isArray(saved.companionNames) ? saved.companionNames : ['', '', ''];

    $('#where').textContent = '目前頁面: ' + PAGE_NAME[page];
    $('#time').value = running || timeStillValid ? (saved.time || defaultTime()) : defaultTime();
    $('#game_custom').value = saved.gameCustom || '';
    $('#presale_code').value = saved.presaleCode || '';
    $('#area_custom').value = saved.areaCustom || '';
    $('#qty').value = saved.quantity || 4;
    $('#name_2').value = cNames[0] || '';
    $('#name_3').value = cNames[1] || '';
    $('#name_4').value = cNames[2] || '';
    $('#f5').checked = saved.reload !== false;
    $('#auto_cap').checked = saved.autoCap !== false;

    refreshGames();
    refreshAreas();

    $('#game_sel').onchange = toggleCustomInputs;
    $('#area_sel').onchange = toggleCustomInputs;
    $('#reload_game').onclick = () => { refreshGames(); say('已重新讀取場次清單'); };
    $('#reload_area').onclick = () => { refreshAreas(); say('已重新讀取票區清單'); };
    $('#start').onclick = start;
    $('#cancel').onclick = cancel;
    $('#auto_cap').onchange = () => saveCfg(readFormCfg());
    $('#min').onclick = () => {
      const b = $('#body');
      b.style.display = b.style.display === 'none' ? '' : 'none';
    };

    if (page === 'ticket') {
      bindAutoCaptchaSubmit(() => $('#auto_cap').checked, say);
    }

    setInterval(() => {
      if (!$('#game_sel').disabled && $('#game_sel').options.length <= 2 && listGames().length > 0) {
        refreshGames();
      }
      if (!$('#area_sel').disabled && $('#area_sel').options.length <= 2 && listAreas().length > 0) {
        refreshAreas();
      }
    }, 800);

    if (running) {
      const id = ++runId;
      setBusy(true);
      runPage(id, saved);
    } else if (state && state.mode === 'armed' && timeStillValid) {
      go(saved);
    } else {
      clearState();
      dismissCookieBanner();
    }
  }

  initPanel();
  setInterval(initPanel, 800);
})();
