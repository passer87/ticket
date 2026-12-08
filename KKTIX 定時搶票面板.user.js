// ==UserScript==
// @name         KKTIX 定時搶票面板
// @namespace    local.kktix.timed
// @version      4.4
// @description  票種下拉選單與關鍵字、避開身障席、選填購票序號/問答、預填同行者姓名(預設4張)、三階段接力自動勾選同意並下一步
// @match        https://kktix.com/*
// @match        https://*.kktix.com/*
// @match        https://*.kktix.cc/*
// @updateURL    https://raw.githubusercontent.com/passer87/ticket/main/KKTIX%20%E5%AE%9A%E6%99%82%E6%90%B6%E7%A5%A8%E9%9D%A2%E6%9D%BF.user.js
// @downloadURL  https://raw.githubusercontent.com/passer87/ticket/main/KKTIX%20%E5%AE%9A%E6%99%82%E6%90%B6%E7%A5%A8%E9%9D%A2%E6%9D%BF.user.js
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const CFG_KEY = 'kktix_timed_cfg_v35', STATE_KEY = 'kktix_timed_state_v35', HOST_ID = 'kktix-shadow-host-v35';
  const RETRY_MS = 25000, PLUS_MS = 200, AGREE_MS = 300, LOOP_MS = 120;

  const SOLD_OUT = /已售完|售完|無票|暫無|sold\s*out/i;
  const WHEELCHAIR = /身障|身心障礙|輪椅|陪同/i;
  const OK_RE = /^(確定|確認|我知道了|同意|是|OK|Confirm)$/i;

  // ---------- 核心精簡工具 ----------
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
    ['input', 'change', 'blur'].forEach((ev) => inp.dispatchEvent(new Event(ev, { bubbles: true })));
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

  // ---------- 彈窗自動確認與階段識別 ----------
  const origConfirm = window.confirm.bind(window);
  window.confirm = (msg) => {
    const st = state();
    return (st?.mode === 'running' && Date.now() < st.until) ? true : origConfirm(msg);
  };

  function clickModalOk() {
    for (const m of qsa('.modal.in, .modal.show, .modal-dialog, [role="dialog"]').filter(visible)) {
      const ok = qsa('button, a.btn, input[type="button"]', m).find((b) => visible(b) && !b.disabled && OK_RE.test(norm(b.textContent || b.value)));
      if (ok) { ok.click(); return true; }
    }
    return false;
  }

  function getStage() {
    const p = location.pathname;
    if (p.includes('/registrations/new')) {
      const hasPlus = qsa('span.ticket-quantity button.plus, button.plus, .btn-default.plus').length > 0;
      const hasForm = qsa('input[name*="contact"], .contact-info, .attendee-info').length > 0;
      return (hasForm && !hasPlus) ? 3 : 2;
    }
    return /\/registrations\/[a-zA-Z0-9_-]+/.test(p) ? 3 : 1;
  }
  const STAGE_NAME = { 1: '活動介紹頁 (階段1)', 2: '選擇票種頁 (階段2)', 3: '填寫表單頁 (階段3)' };

  // ---------- 票種掃描與選票 ----------
  function listTickets() {
    return qsa('div.ticket-unit, tr.ticket-unit, .display-table-row').map((unit) => {
      const el = qs('.ticket-name, td.name', unit);
      const own = el ? [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('') : '';
      return { unit, name: norm(own) || norm(el?.textContent), fullText: norm(unit.textContent) };
    }).filter((x) => x.name);
  }

  function findPlus(c) {
    const list = listTickets();
    const isAny = !c.ticketMode || c.ticketMode === '__ANY__';
    const kList = c.ticketMode === '__CUSTOM__' ? kws(c.ticketCustom) : (!isAny ? [c.ticketMode] : []);
    for (const { unit, name, fullText } of list) {
      if (SOLD_OUT.test(fullText)) continue;
      if (kList.length ? !(matchAny(name, kList) || matchAny(fullText, kList)) : WHEELCHAIR.test(name)) continue;
      const btn = qs('span.ticket-quantity button.plus, button.plus, .btn-default.plus, [ng-click*="plus"]', unit);
      if (btn && !btn.disabled) return btn;
    }
    return null;
  }

  // ---------- 購票序號 / 問答與同行者姓名 ----------
  function fillPresaleOrQuestion(c) {
    const code = (c.presaleCode || '').trim();
    if (!code) return false;
    const inp = qsa('input[type="text"], input:not([type])').find((i) => {
      if (!visible(i) || i.disabled || i.readOnly || i.closest('#' + HOST_ID) || i.value.trim() === code) return false;
      const hint = `${i.placeholder} ${i.name} ${i.id} ${i.getAttribute('ng-model') || ''} ${norm((i.closest('.form-group, .control-group, .row, div') || {}).textContent)}`.toLowerCase();
      return /code|coupon|promo|invite|answer|question|verify|序號|邀請碼|優惠碼|通關|答案|驗證|請輸入/.test(hint);
    });
    if (!inp) return false;
    setInputVal(inp, code);
    const applyBtn = qsa('button, a.btn', inp.closest('.form-group, .input-group, .row, div') || document)
      .find((b) => visible(b) && !b.disabled && /^(驗證|套用|確認|送出|兌換|Verify|Apply)$/i.test(norm(b.textContent)));
    if (applyBtn) applyBtn.click();
    return true;
  }

  function fillNames(c) {
    const names = (c.companionNames || []).map((n) => n.trim()).filter(Boolean);
    if (!names.length) return 0;
    const targets = qsa('input[type="text"], input:not([type])').filter((inp) => {
      if (!visible(inp) || inp.disabled || inp.readOnly || inp.closest('#' + HOST_ID) || inp.value.trim()) return false;
      const attr = `${inp.id} ${inp.name} ${inp.placeholder} ${inp.getAttribute('ng-model') || ''}`.toLowerCase();
      const lbl = norm((inp.closest('.form-group, .control-group, tr, .row, li, div') || {}).textContent).toLowerCase();
      if (/verify|captcha|checkcode|promo|coupon|code|phone|tel|mobile|email|mail|idcard|identity|passport/.test(attr)) return false;
      if (/手機|電話|信箱|email|身分證|護照|序號|優惠|驗證/.test(lbl)) return false;
      return /name|姓名|持票人|購買人|參加人|attendee/.test(attr + ' ' + lbl);
    });
    let count = 0;
    targets.forEach((inp, i) => { if (names[i]) { setInputVal(inp, names[i]); count++; } });
    return count;
  }

  // ---------- 同意條款與送出按鈕 ----------
  let agreeTries = 0;
  function findAgreeChk() {
    const byId = qs('#person_agree_terms');
    if (byId && visible(byId.parentElement || byId)) return byId;
    return qsa('input[type="checkbox"]').find((el) => {
      const box = el.closest('label, div, p, li') || el.parentElement;
      return box && visible(box) && /閱讀並同意|服務條款|隱私權/.test(box.textContent);
    }) || null;
  }

  function ensureAgree() {
    const chk = findAgreeChk();
    if (!chk) return false;
    if (chk.checked) return true;
    const lbl = qs(`label[for="${chk.id}"]`) || chk.closest('label');
    (++agreeTries % 2 === 1 || !lbl) ? chk.click() : lbl.click();
    chk.dispatchEvent(new Event('change', { bubbles: true }));
    return chk.checked;
  }

  function findNextBtn() {
    const sel = "button[ng-click='challenge()'], button[ng-click*='challenge'], button[ng-click*='confirm'], button[ng-click*='submit'], .register-new-next-button-area .btn-primary, .form-actions .btn-primary";
    const bySel = qsa(sel).find((b) => visible(b) && !b.disabled && !b.classList.contains('disabled'));
    return bySel || qsa('button, a.btn, input[type="submit"]').find((b) =>
      visible(b) && !b.disabled && !b.classList.contains('disabled') && /^(下一步|確認表單資料|確認|完成訂購|送出)$/i.test(norm(b.textContent || b.value))) || null;
  }

  // ---------- 面板與三階段流程 ----------
  let runId = 0;

  function initPanel() {
    if (!document.body || qs('#' + HOST_ID)) return;
    const host = Object.assign(document.createElement('div'), { id: HOST_ID });
    host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        *{box-sizing:border-box;font-family:-apple-system,"Segoe UI","Microsoft JhengHei",sans-serif}
        .panel{--c:#2b6cb0;width:320px;max-height:92vh;overflow-y:auto;background:#fff;color:#222;border:2px solid var(--c);border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.35);font-size:13px}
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
        <div class="head"><span>KKTIX 三階段搶票 v4.1</span><button id="min">—</button></div>
        <div class="body" id="body">
          <div id="where"></div>
          <label>開賣時間 (設過去時間=立即執行)<input id="time" type="datetime-local" step="1"></label>
          <label>票種選擇<span class="row"><select id="ticket_sel"></select><button id="reload">↻</button></span><input id="ticket_custom" class="sub" placeholder="票種關鍵字，逗號分隔"></label>
          <label>購票序號 / 問答答案 (選填)<input id="presale_code" placeholder="無則留空"></label>
          <label>張數 (預設 4 張)<input id="qty" type="number" min="1" max="10" value="4"></label>
          <label>同行者姓名 (第 2~4 張)<div class="grid3"><input id="n2" placeholder="第2張"><input id="n3" placeholder="第3張"><input id="n4" placeholder="第4張"></div></label>
          <label class="chk"><input id="f5" type="checkbox" checked> 到時間先 F5 重新整理</label>
          <label class="chk"><input id="auto_submit" type="checkbox" checked> 表單頁勾選同意後自動按確認/下一步</label>
          <div class="btns"><button id="start" class="pri">開始</button><button id="cancel">取消</button></div>
          <div id="status">尚未開始</div>
        </div>
      </div>`;
    document.body.appendChild(host);

    const $ = (s) => qs(s, root);
    const say = (t) => { $('#status').textContent = t; };
    const LOCK_IDS = ['#time', '#ticket_sel', '#ticket_custom', '#reload', '#presale_code', '#qty', '#n2', '#n3', '#n4', '#f5', '#start'];
    const setBusy = (b) => LOCK_IDS.forEach((s) => { $(s).disabled = b; });
    const finish = () => {
      state(null);
      if (location.hash.includes('kk_auto=1')) history.replaceState(null, '', location.pathname + location.search);
      setBusy(false);
    };

    const saved = Object.assign({ time: '', ticketMode: '__ANY__', ticketCustom: '', presaleCode: '', quantity: 4, companionNames: ['', '', ''], reload: true, autoFormSubmit: true }, cfg());
    const toggleSub = () => { $('#ticket_custom').style.display = $('#ticket_sel').value === '__CUSTOM__' ? 'block' : 'none'; };

    function refreshTickets() {
      const sel = $('#ticket_sel'), want = sel.value || saved.ticketMode || '__ANY__';
      const list = [...new Set([...listTickets().map((x) => x.name), ...(want && !want.startsWith('__') ? [want] : [])])];
      sel.innerHTML = `<option value="__ANY__">⚡ 自動選第一個可買票種 (避開身障)</option>` +
        list.map((n) => `<option value="${n}">${n}</option>`).join('') +
        `<option value="__CUSTOM__">✏️ 手動輸入關鍵字</option>`;
      sel.value = (want.startsWith('__') || list.includes(want)) ? want : '__ANY__';
      toggleSub();
    }

    async function runSteps(id, c) {
      const deadline = Date.now() + RETRY_MS;
      let clicks = 0, s2Done = false, s3Done = false;
      agreeTries = 0;

      while (id === runId && Date.now() < deadline) {
        const stg = getStage();
        $('#where').textContent = '目前頁面: ' + STAGE_NAME[stg];

        if (stg === 1) {
          const regBtn = qs('a[href*="/registrations/new"], a.btn-point');
          if (regBtn && visible(regBtn)) {
            say('階段1：點擊「我要訂購」...');
            state({ mode: 'running', until: Date.now() + 60000 });
            location.href = regBtn.href.split('#')[0] + '#kk_auto=1&qty=' + encodeURIComponent(c.quantity);
            return;
          }
        } else if (stg === 2) {
          if (fillPresaleOrQuestion(c)) { say('階段2：已填入購票序號/問答...'); await sleep(250); continue; }
          if (clicks < c.quantity) {
            const plus = findPlus(c);
            if (plus) { plus.click(); say(`階段2：選擇票種 按 + (${++clicks}/${c.quantity})`); await sleep(clicks >= c.quantity ? 250 : PLUS_MS); }
            else await sleep(LOOP_MS);
            continue;
          }
          const chk2 = findAgreeChk();
          if (chk2 && !chk2.checked) { ensureAgree(); await sleep(AGREE_MS); continue; }
          if (!s2Done) {
            const next = findNextBtn();
            if (next) {
              s2Done = true; state({ mode: 'running', until: Date.now() + 60000 });
              say('階段2：已按下一步，前往表單頁...');
              next.click(); setTimeout(clickModalOk, 200); await sleep(600); continue;
            }
          }
        } else if (stg === 3) {
          const filled = fillNames(c);
          if (filled) { say(`階段3：已自動填入 ${filled} 位同行者姓名...`); await sleep(200); continue; }
          const chk = findAgreeChk();
          if (chk && !chk.checked) { ensureAgree(); say('階段3：勾選同意條款...'); await sleep(AGREE_MS); continue; }
          if (chk && chk.checked) {
            if (!$('#auto_submit').checked) { say('✅ 階段3：已完成填寫與勾選同意！請確認送出'); return finish(); }
            if (!s3Done) {
              const btn = findNextBtn();
              if (btn) {
                s3Done = true; await sleep(150); btn.click(); setTimeout(clickModalOk, 200);
                say('✅ 階段3：已完成填寫並點擊確認！'); return finish();
              }
            }
          }
        }
        await sleep(LOOP_MS);
      }
      if (id === runId) { say('等待逾時或已完成操作'); finish(); }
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
      state({ mode: 'running', until: Date.now() + 60000 });
      if (c.reload) return location.reload();
      await runSteps(id, c);
    }

    const readCfg = () => {
      const quantity = Math.max(1, Math.min(10, parseInt($('#qty').value, 10) || 4));
      $('#qty').value = quantity;
      return {
        time: $('#time').value, ticketMode: $('#ticket_sel').value || '__ANY__', ticketCustom: $('#ticket_custom').value.trim(),
        presaleCode: $('#presale_code').value.trim(), quantity, companionNames: [$('#n2').value.trim(), $('#n3').value.trim(), $('#n4').value.trim()],
        reload: $('#f5').checked, autoFormSubmit: $('#auto_submit').checked
      };
    };

    const hashQty = (location.hash.match(/qty=(\d+)/) || [])[1];
    if (hashQty) saved.quantity = parseInt(hashQty, 10) || 4;
    const st = state(), running = (st?.mode === 'running' && Date.now() < st.until) || location.hash.includes('kk_auto=1');
    const armed = st?.mode === 'armed' && saved.time && new Date(saved.time) > Date.now();

    $('#where').textContent = '目前頁面: ' + STAGE_NAME[getStage()];
    $('#time').value = (running || armed) ? (saved.time || defaultTime()) : defaultTime();
    $('#ticket_custom').value = saved.ticketCustom; $('#presale_code').value = saved.presaleCode;
    $('#qty').value = saved.quantity; $('#f5').checked = saved.reload !== false; $('#auto_submit').checked = saved.autoFormSubmit !== false;
    ['#n2', '#n3', '#n4'].forEach((s, i) => { $(s).value = (saved.companionNames || [])[i] || ''; });
    refreshTickets();

    $('#ticket_sel').onchange = toggleSub;
    $('#reload').onclick = () => { refreshTickets(); say('已重新讀取票種'); };
    $('#auto_submit').onchange = () => cfg(readCfg());
    $('#min').onclick = () => { const b = $('#body'); b.style.display = b.style.display === 'none' ? '' : 'none'; };
    $('#cancel').onclick = () => { runId++; finish(); say('已取消'); };
    $('#start').onclick = () => {
      const c = readCfg(); if (!c.time) return say('請設定開賣時間');
      cfg(c);
      if (new Date(c.time) <= Date.now()) { setBusy(true); state({ mode: 'running', until: Date.now() + 60000 }); runSteps(++runId, c); }
      else { state({ mode: 'armed', until: new Date(c.time).getTime() + 60000 }); go(c); }
    };

    setInterval(() => {
      const stg = getStage();
      $('#where').textContent = '目前頁面: ' + STAGE_NAME[stg];
      if (stg === 3) ensureAgree();
      if (!$('#ticket_sel').disabled && $('#ticket_sel').options.length <= 2 && listTickets().length) refreshTickets();
    }, 400);

    if (running) { setBusy(true); runSteps(++runId, saved); }
    else if (armed) go(saved);
    else state(null);
  }

  initPanel();
  setInterval(initPanel, 600);
})();
