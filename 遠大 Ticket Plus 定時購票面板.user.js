// ==UserScript==
// @name         遠大 Ticket Plus 定時購票面板
// @namespace    local.ticketplus.timed
// @version      4.3
// @description  票區與場次下拉選單、避開身障席、選填購票序號(含自動確認彈窗)、預填同行者姓名(預設4張)、避開文化幣勾選同意並自動下一步
// @match        https://ticketplus.com.tw/*
// @match        https://*.ticketplus.com.tw/*
// @updateURL    https://raw.githubusercontent.com/passer87/ticket/main/%E9%81%A0%E5%A4%A7%20Ticket%20Plus%20%E5%AE%9A%E6%99%82%E8%B3%BC%E7%A5%A8%E9%9D%A2%E6%9D%BF.user.js
// @downloadURL  https://raw.githubusercontent.com/passer87/ticket/main/%E9%81%A0%E5%A4%A7%20Ticket%20Plus%20%E5%AE%9A%E6%99%82%E8%B3%BC%E7%A5%A8%E9%9D%A2%E6%9D%BF.user.js
// @run-at       document-idle
// @grant        none
// ==/UserScript==
// ==/UserScript==

(function () {
  'use strict';

  const RETRY_SECONDS = 30;          // 每個頁面找不到目標時最多重試幾秒
  const PAGE_WAIT_MS = 3500;         // 活動頁找不到立即購買時先等幾毫秒再重整
  const RELOAD_DELAY_MS = 800;       // 重新整理前的間隔
  const RUN_WINDOW_MS = 120 * 1000;  // 到時間後這段時間內換頁會自動繼續
  const MAX_HOPS = 15;               // 自動點擊上限
  const MAX_VERIFY_TRIES = 2;        // 購票序號最多自動送出次數
  const LOOP_DELAY_MS = 80;          // 巡檢間隔
  const CFG_KEY = 'tp_timed_cfg_v4';
  const STATE_KEY = 'tp_timed_state_v4';
  const HOST_ID = 'tp-shadow-host-v4';

  const SOLD_OUT = /已售完|售完|無票|暫無|sold\s*out/i;
  const WHEELCHAIR = /身心障礙|身障|輪椅|陪同/i;
  const NEXT_TEXT = /^(下一步|確認張數|立即訂購|確認訂購|確認|結帳|送出)$/;
  const CONFIRM_BTN_TEXT = /^(確定|確認|是|OK|Confirm)$/i;
  const CLICKABLE = 'button, .v-btn:not(a)';
  const PRICE_RE = /(NT\$|NT\.|NTD|\$|＄)\s*\d|\d[\d,]*\s*元/;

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
  const isDisabled = (e) =>
    !!(e.disabled || e.getAttribute('aria-disabled') === 'true' || /(^|\s)(v-btn--disabled|disabled)(\s|$)/.test(e.className || ''));

  const innermost = (list) => list.filter((c) => !list.some((o) => o !== c && c.contains(o)));
  const inNav = (e) => !!e.closest('header, nav, footer, [role="tablist"], [role="tab"], .v-tabs, .v-tab, .v-app-bar, .v-toolbar, #' + HOST_ID);

  // ---------- 判斷目前所在頁面 ----------
  function pageOf() {
    const p = location.pathname + location.hash;
    if (p.includes('/activity/')) return 'activity';
    if (p.includes('/order/') || p.includes('/confirm') || p.includes('/checkout')) return 'order';
    return 'home';
  }

  const PAGE_NAME = {
    activity: '活動場次頁',
    order: '選票區／確認頁',
    home: '首頁／其他頁面'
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

  // 偵測並點擊網頁內跳出的自訂確認彈窗按鈕 (Vuetify Dialog / Modal 等)
  function clickCustomConfirmModal() {
    const modalSelectors = '.v-dialog--active, .modal.in, .modal.show, [role="dialog"], .swal2-container';
    const modals = [...document.querySelectorAll(modalSelectors)].filter((m) => visible(m) && !m.closest('#' + HOST_ID));
    for (const m of modals) {
      const btns = [...m.querySelectorAll('button, .v-btn, a')].filter(visible);
      const okBtn = btns.find((b) => CONFIRM_BTN_TEXT.test(norm(b.textContent || b.value)));
      if (okBtn && !isDisabled(okBtn)) {
        okBtn.click();
        return true;
      }
    }
    return false;
  }

  // ---------- 自動掃描頁面上的「場次」與「票區/票種」 ----------
  const sessionRows = () => [...document.querySelectorAll('.sesstion-item, .session-item')].filter(visible);

  function cleanGameLabel(row) {
    const clone = row.cloneNode(true);
    clone.querySelectorAll('button, a, input').forEach((el) => el.remove());
    return norm(clone.textContent).replace(/立即購買|尚未開賣|已售完|售完/g, '').trim();
  }

  function listGames() {
    const names = [];
    sessionRows().forEach((r) => {
      const t = cleanGameLabel(r);
      if (t) names.push(t);
    });
    return [...new Set(names)];
  }

  function plusButtons() {
    return innermost([...document.querySelectorAll(CLICKABLE)].filter((e) => visible(e) && !inNav(e) && (
      e.querySelector('[class*="mdi-plus"]') ||
      /^[+＋]$/.test(norm(e.textContent)) ||
      /增加|plus|add/i.test(e.getAttribute('aria-label') || '')
    )));
  }

  function areaRowText(b, kw, all) {
    let cur = b;
    while (cur.parentElement && cur.parentElement !== document.body) {
      cur = cur.parentElement;
      if (all.filter((o) => cur.contains(o)).length > 1) return null;
      const text = norm(cur.textContent);
      if (text.length > 600) break;
      if (!kw.length && WHEELCHAIR.test(text)) return null;
      if (kw.length ? kw.some((k) => text.includes(k)) : PRICE_RE.test(text)) return text;
    }
    return null;
  }

  function cleanAreaName(rawText) {
    return norm(rawText)
      .replace(/熱賣中|已售完|售完|剩餘\s*\d+|sold\s*out|[+＋-－]/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function listAreas() {
    const names = [];
    [...document.querySelectorAll('.v-expansion-panel-header')].filter((e) => visible(e) && !inNav(e)).forEach((h) => {
      const t = cleanAreaName(h.textContent);
      if (t && !WHEELCHAIR.test(t)) names.push(t);
    });
    const all = plusButtons();
    all.forEach((b) => {
      const text = areaRowText(b, [], all);
      if (text) {
        const clean = cleanAreaName(text);
        if (clean) names.push(clean);
      }
    });
    return [...new Set(names)];
  }

  // ---------- 自動填入第 2~4 張同行者姓名 (略過已自動帶入的會員姓名) ----------
  function fillCompanionNames(c) {
    const names = (c.companionNames || []).map((n) => n.trim()).filter(Boolean);
    if (!names.length) return 0;

    const emptyNameInputs = [...document.querySelectorAll('input[type="text"], input:not([type])')]
      .filter((inp) => {
        if (!visible(inp) || inNav(inp) || inp.disabled || inp.readOnly) return false;
        if (inp.value.trim() !== '') return false; // 已有自動帶入會員名稱的欄位直接跳過

        const attrHint = ((inp.id || '') + ' ' + (inp.name || '') + ' ' + (inp.placeholder || '')).toLowerCase();
        if (/verify|captcha|checkcode|promo|coupon|code|phone|tel|mobile|email|mail|idcard|identity|passport/.test(attrHint)) return false;

        const labelText = norm((inp.closest('.v-input, tr, .form-group, .row, li, div') || {}).textContent || '');
        if (/手機|電話|信箱|email|身分證|護照|序號|優惠|驗證/.test(labelText.toLowerCase())) return false;

        return /name|姓名|持票人|購買人|參加人/.test(attrHint) || /姓名|持票人|購買人|參加人/.test(labelText);
      });

    let filled = 0;
    emptyNameInputs.forEach((inp, idx) => {
      if (names[idx]) {
        inp.focus();
        inp.value = names[idx];
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        filled++;
      }
    });
    return filled;
  }

  // ---------- 各頁面自動化動作 ----------
  function sessionStatus() {
    return sessionRows().map((r) => {
      const m = norm(r.textContent).match(/\d{1,2}\/\d{1,2}|\d{4}-\d{2}-\d{2}/);
      const b = r.querySelector('button');
      return (m ? m[0] : '?') + '「' + (b ? norm(b.textContent) : '無按鈕') + '」';
    }).join(' ; ');
  }

  function actActivity(c) {
    const targetList = c.gameMode === '__CUSTOM__'
      ? kws(c.gameCustom)
      : (c.gameMode && c.gameMode !== '__ANY__' ? [c.gameMode] : []);

    const rows = sessionRows();
    for (const row of rows) {
      const rowText = norm(row.textContent);
      if (SOLD_OUT.test(rowText)) continue;
      if (!matchAny(rowText, targetList)) continue;
      const btn = [...row.querySelectorAll('button.nextBtn, button, .v-btn')]
        .find((e) => visible(e) && norm(e.textContent) === '立即購買' && !isDisabled(e));
      if (btn) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  // 遠大購票序號 / 驗證碼 / 優惠碼自動填寫與送出 (無填寫或無此欄位則自動跳過)
  function actPresaleVerify(c) {
    const codeStr = (c.presaleCode || '').trim();
    if (!codeStr) return false;

    const inputs = [...document.querySelectorAll('input[type="text"], input:not([type])')]
      .filter((inp) => {
        if (!visible(inp) || inNav(inp) || inp.disabled || inp.readOnly) return false;
        if (inp.value.trim() === codeStr) return false;
        const hint = ((inp.placeholder || '') + ' ' + (inp.name || '') + ' ' + (inp.id || '') + ' ' +
          norm((inp.closest('.v-input, .row, .form-group, div') || {}).textContent || '')).toLowerCase();
        return /序號|驗證|優惠|邀請|資格|通關|密碼|promo|coupon|code|verify|answer/.test(hint);
      });

    if (!inputs.length) return false;

    const inp = inputs[0];
    inp.focus();
    inp.value = codeStr;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));

    const container = inp.closest('.v-card, .row, form, .container, div') || document;
    const submitBtn = [...container.querySelectorAll(CLICKABLE)]
      .find((b) => visible(b) && !inNav(b) && !isDisabled(b) && /^(驗證|送出|確認|確定|套用|兌換|submit|verify)$/i.test(norm(b.textContent)));

    if (submitBtn) {
      submitBtn.click();
      setTimeout(clickCustomConfirmModal, 150);
      setTimeout(clickCustomConfirmModal, 450);
      return true;
    }
    return false;
  }

  function tryExpandArea(c) {
    const isAny = !c.areaMode || c.areaMode === '__ANY__';
    const kw = c.areaMode === '__CUSTOM__' ? kws(c.areaCustom) : (!isAny ? [c.areaMode] : []);
    const headers = [...document.querySelectorAll('.v-expansion-panel-header')].filter((e) => visible(e) && !inNav(e));
    for (const h of headers) {
      const text = norm(h.textContent);
      if (SOLD_OUT.test(text)) continue;
      if (isAny && WHEELCHAIR.test(text)) continue;
      if ((!kw.length || kw.some((k) => text.includes(k))) && h.getAttribute('aria-expanded') !== 'true') {
        h.click();
        return true;
      }
    }
    return false;
  }

  function findAreaPlus(c) {
    const all = plusButtons();
    const isAny = !c.areaMode || c.areaMode === '__ANY__';
    const kw = c.areaMode === '__CUSTOM__' ? kws(c.areaCustom) : (!isAny ? [c.areaMode] : []);
    for (const b of all) {
      const text = areaRowText(b, kw, all);
      if (text === null || SOLD_OUT.test(text)) continue;
      return b;
    }
    return kw.length ? null : (all.find((b) => !isDisabled(b)) || null);
  }

  function findNext() {
    return [...document.querySelectorAll(CLICKABLE)]
      .find((e) => visible(e) && !inNav(e) && NEXT_TEXT.test(norm(e.textContent)) && !isDisabled(e));
  }

  // 精準勾選「閱讀並同意」(嚴格避開文化幣)
  function simpleCheck() {
    const list = document.querySelectorAll('input');
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      if (el.type === 'checkbox' && !inNav(el) && !el.checked) {
        let p = el.parentElement;
        let rowText = '';
        for (let step = 0; step < 4 && p; step++) {
          rowText = norm(p.textContent);
          if (rowText.length > 2) break;
          p = p.parentElement;
        }
        if (rowText.indexOf('文化幣') !== -1) continue;
        if (/閱讀並同意|服務條款|隱私權/.test(rowText)) {
          el.click();
          return true;
        }
      }
    }
    return false;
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
        .panel { width: 320px; max-height: 92vh; overflow-y: auto; background: #fff; color: #222; border: 2px solid #2d9cdb; border-radius: 10px;
                 box-shadow: 0 6px 20px rgba(0,0,0,.3); font-size: 13px; }
        .head { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; position: sticky; top: 0; z-index: 2;
                background: #2d9cdb; color: #fff; border-radius: 8px 8px 0 0; font-weight: bold; font-size: 14px; }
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
        .chk input { width: 15px; height: 15px; accent-color: #2d9cdb; }
        .btns { display: flex; gap: 8px; margin-top: 2px; }
        .btns button { flex: 1; padding: 7px 10px; border-radius: 6px; border: 1px solid #bbb; background: #f3f3f3; cursor: pointer; font-size: 14px; font-weight: bold; }
        .btns .primary { background: #2d9cdb; border-color: #2d9cdb; color: #fff; }
        button:disabled, input:disabled, select:disabled { opacity: .5; cursor: not-allowed; }
        #status { font-size: 12px; color: #333; background: #f6f6f6; border-radius: 6px; padding: 6px 8px; min-height: 32px; word-break: break-all; }
        #where { font-size: 11px; color: #888; }
      </style>
      <div class="panel">
        <div class="head"><span>遠大定時購票 v4.1</span><button id="min" title="收合/展開">—</button></div>
        <div class="body" id="body">
          <div id="where"></div>
          <label>開賣時間 (設過去時間=按開始立即執行)
            <input id="time" type="datetime-local" step="1">
          </label>
          <label>場次選擇 (從活動頁自動讀取)
            <span class="row">
              <select id="game_sel"></select>
              <button id="reload_game" title="重新讀取場次">↻</button>
            </span>
            <input id="game_custom" class="sub-inp" type="text" placeholder="輸入場次關鍵字，可用逗號分隔 (例: 12/24)">
          </label>
          <label>購票序號 / 驗證碼 (選填，無序號自動跳過)
            <input id="presale_code" type="text" placeholder="若該場次需輸入序號請填寫，否則留空">
          </label>
          <label>票區／票種選擇 (從選票區頁自動讀取)
            <span class="row">
              <select id="area_sel"></select>
              <button id="reload_area" title="重新讀取票區">↻</button>
            </span>
            <input id="area_custom" class="sub-inp" type="text" placeholder="輸入票區關鍵字，可用逗號分隔 (例: 全票,搖滾)">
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
          <label class="chk"><input id="f5" type="checkbox"> 到時間先 F5 重新整理 (SPA網頁通常免勾)</label>
          <label class="chk"><input id="auto_next" type="checkbox" checked> 自動勾選同意並按「下一步」</label>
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
      reload: false,
      autoNext: true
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

    async function runLoop(id, c) {
      const st0 = getState() || { mode: 'running', until: Date.now() + RUN_WINDOW_MS };
      let hops = st0.hops || 0;
      let reloads = st0.reloads || 0;
      let verifyTries = st0.verifyTries || 0;
      let curPage = null, since = Date.now(), clicks = 0, expanded = false;
      let step1NextClicked = false;
      let step2NextClicked = false;

      say('執行中...');

      while (id === runId) {
        const pg = pageOf();
        $('#where').textContent = '目前頁面: ' + PAGE_NAME[pg];

        if (pg !== curPage) {
          curPage = pg;
          since = Date.now();
          clicks = 0;
          expanded = false;
          step1NextClicked = false;
          step2NextClicked = false;
        }
        const elapsed = Date.now() - since;

        if (pg === 'home') {
          if (elapsed > 3000) {
            say('目前在首頁，已自動停止。請點進活動頁後再按開始');
            finish();
            return;
          }
          await sleep(100);
          continue;
        }

        if (pg === 'activity') {
          if (hops >= MAX_HOPS) {
            say('已停止: 自動點擊「立即購買」超過 ' + MAX_HOPS + ' 次仍停在活動頁');
            finish();
            return;
          }
          if (actActivity(c)) {
            hops++;
            setState(Object.assign({}, st0, { hops, reloads, verifyTries }));
            say('已點擊「立即購買」 (第 ' + hops + ' 次), 等待進入選票區頁...');
            await sleep(1200);
            since = Date.now();
            continue;
          }
          if (elapsed > PAGE_WAIT_MS) {
            if (Date.now() < st0.until && c.reload) {
              reloads++;
              setState(Object.assign({}, st0, { hops, reloads, verifyTries }));
              say('找不到可買場次 (' + (sessionStatus() || '讀取中') + ') → 重新整理 (第 ' + reloads + ' 次)...');
              await sleep(RELOAD_DELAY_MS);
              if (id !== runId) return;
              location.reload();
              return;
            }
            if (Date.now() >= st0.until) {
              say('逾時: 找不到可買的場次 (' + (sessionStatus() || '無場次') + ')');
              finish();
              return;
            }
          }
        } else if (pg === 'order') {
          // 若畫面上出現購票序號/資格驗證欄位且有填寫序號，優先自動填入驗證
          if (c.presaleCode && verifyTries < MAX_VERIFY_TRIES && actPresaleVerify(c)) {
            verifyTries++;
            setState(Object.assign({}, st0, { hops, reloads, verifyTries }));
            say('已自動填入購票序號並送出驗證 (第 ' + verifyTries + ' 次)...');
            await sleep(600);
            continue;
          }

          if (clicks < c.quantity && plusButtons().length > 0) {
            const plus = findAreaPlus(c);
            if (plus && !isDisabled(plus)) {
              plus.click();
              clicks++;
              say('已按 + (' + clicks + '/' + c.quantity + ')');
              await sleep(160);
            } else if (!expanded && elapsed > 300) {
              if (tryExpandArea(c)) {
                expanded = true;
                await sleep(250);
              }
            }
          } else {
            // 若進入第二頁 (沒有 + 按鈕) 或頁面上有空白實名制姓名欄，自動填入同行者姓名
            const filledCount = fillCompanionNames(c);
            if (filledCount > 0) {
              say(`已自動填入 ${filledCount} 位同行者姓名...`);
              await sleep(180);
              continue;
            }

            // 只針對「我已經閱讀並同意」打勾，不會勾文化幣
            if (simpleCheck()) {
              say('已自動打勾「我已經閱讀並同意」...');
              await sleep(200);
              continue;
            }

            if (!$('#auto_next').checked) {
              say('已完成選擇/填寫，請手動按「下一步」');
              finish();
              return;
            }

            // 第一頁（選張數頁）按下一步
            if (!step1NextClicked && plusButtons().length > 0) {
              const next = findNext();
              if (next) {
                step1NextClicked = true;
                next.click();
                setTimeout(clickCustomConfirmModal, 200);
                say('已按選票頁「下一步」，等待進入聯絡人資訊頁...');
                since = Date.now();
                await sleep(800);
                continue;
              }
            }

            // 第二頁（聯絡人資訊頁，沒有 + 按鈕）按下一步
            if (!step2NextClicked && plusButtons().length === 0) {
              const next = findNext();
              if (next) {
                step2NextClicked = true;
                next.click();
                setTimeout(clickCustomConfirmModal, 200);
                say('🎉 已於聯絡人資訊頁按下一步！請接手後續結帳');
                finish();
                return;
              }
            }
          }

          if (elapsed > RETRY_SECONDS * 1000) {
            say('結束: 等待逾時或已完成操作');
            finish();
            return;
          }
        }
        await sleep(LOOP_DELAY_MS);
      }
    }

    async function go(c) {
      const id = ++runId;
      setBusy(true);
      const ok = await countdown(id, new Date(c.time).getTime());
      if (!ok) return;
      setState({ mode: 'running', until: Date.now() + RUN_WINDOW_MS });
      if (c.reload && pageOf() === 'activity') {
        location.reload();
        return;
      }
      await runLoop(id, c);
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
        autoNext: $('#auto_next').checked
      };
    }

    function start() {
      if (pageOf() === 'home') {
        return say('⚠️ 目前在首頁！請先點進你要購買的「活動頁」再按開始');
      }
      const c = readFormCfg();
      if (!c.time) return say('請設定開賣時間');
      saveCfg(c);

      if (new Date(c.time).getTime() <= Date.now()) {
        const id = ++runId;
        setBusy(true);
        setState({ mode: 'running', until: Date.now() + RUN_WINDOW_MS });
        runLoop(id, c);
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

    $('#where').textContent = '目前頁面: ' + PAGE_NAME[pageOf()];
    $('#time').value = running || timeStillValid ? (saved.time || defaultTime()) : defaultTime();
    $('#game_custom').value = saved.gameCustom || '';
    $('#presale_code').value = saved.presaleCode || '';
    $('#area_custom').value = saved.areaCustom || '';
    $('#qty').value = saved.quantity || 4;
    $('#name_2').value = cNames[0] || '';
    $('#name_3').value = cNames[1] || '';
    $('#name_4').value = cNames[2] || '';
    $('#f5').checked = !!saved.reload;
    $('#auto_next').checked = saved.autoNext !== false;

    refreshGames();
    refreshAreas();

    $('#game_sel').onchange = toggleCustomInputs;
    $('#area_sel').onchange = toggleCustomInputs;
    $('#reload_game').onclick = () => { refreshGames(); say('已重新讀取場次清單'); };
    $('#reload_area').onclick = () => { refreshAreas(); say('已重新讀取票區清單'); };
    $('#start').onclick = start;
    $('#cancel').onclick = cancel;
    $('#auto_next').onchange = () => saveCfg(readFormCfg());
    $('#min').onclick = () => {
      const b = $('#body');
      b.style.display = b.style.display === 'none' ? '' : 'none';
    };

    // 背景自動偵測動態載入的場次/票區並填入下拉選單
    setInterval(() => {
      $('#where').textContent = '目前頁面: ' + PAGE_NAME[pageOf()];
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
      runLoop(id, saved);
    } else if (state && state.mode === 'armed' && timeStillValid) {
      go(saved);
    } else {
      clearState();
    }
  }

  setTimeout(() => {
    initPanel();
    setInterval(initPanel, 800);
  }, 1000);
})();
