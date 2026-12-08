// ==UserScript==
// @name         KKTIX 定時搶票面板
// @namespace    local.kktix.timed
// @version      4.3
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

  const RETRY_SECONDS = 25;
  const PLUS_DELAY_MS = 200;   // 每次按 + 號的穩定間隔 (毫秒)
  const AGREE_DELAY_MS = 300;  // 勾選同意條款後的穩定等待 (毫秒)
  const LOOP_DELAY_MS = 120;   // 巡檢迴圈間隔 (毫秒)

  const CFG_KEY = 'kktix_timed_cfg_v35';
  const STATE_KEY = 'kktix_timed_state_v35';
  const HOST_ID = 'kktix-shadow-host-v35';

  const SOLD_OUT = /已售完|售完|無票|暫無|sold\s*out/i;
  const WHEELCHAIR = /身障|身心障礙|輪椅|陪同/i;
  const CONFIRM_BTN_TEXT = /^(確定|確認|我知道了|同意|是|OK|Confirm)$/i;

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

  // ---------- 攔截原生 confirm() 彈窗 (僅在搶票執行中自動按確定) ----------
  const origConfirm = window.confirm.bind(window);
  window.confirm = function (msg) {
    const st = getState();
    if (st && st.mode === 'running' && Date.now() < st.until) {
      return true;
    }
    return origConfirm(msg);
  };

  // 偵測並點擊 KKTIX 網頁內的注意事項 / 確認彈窗按鈕
  function clickCustomConfirmModal() {
    const modals = [...document.querySelectorAll('.modal.in, .modal.show, .modal-dialog, [role="dialog"]')].filter(visible);
    for (const m of modals) {
      const btns = [...m.querySelectorAll('button, a.btn, input[type="button"]')].filter(visible);
      const okBtn = btns.find((b) => CONFIRM_BTN_TEXT.test(norm(b.textContent || b.value)));
      if (okBtn && !okBtn.disabled) {
        okBtn.click();
        return true;
      }
    }
    return false;
  }

  // ---------- 判斷目前在第幾階段 ----------
  function getStage() {
    const p = location.pathname;
    if (p.includes('/registrations/new')) {
      const hasPlus = document.querySelectorAll('span.ticket-quantity button.plus, button.plus, .btn-default.plus').length > 0;
      const hasForm = document.querySelectorAll('input[name*="contact"], .contact-info, .attendee-info').length > 0;
      if (hasForm && !hasPlus) return 3;
      return 2;
    }
    if (/\/registrations\/[a-zA-Z0-9_-]+/.test(p)) {
      return 3;
    }
    return 1;
  }

  const STAGE_NAME = {
    1: '活動介紹頁 (階段1)',
    2: '選擇票種頁 (階段2)',
    3: '填寫表單頁 (階段3)'
  };

  // ---------- 讀取頁面上的票種 ----------
  function ticketNameOf(unit) {
    const el = unit.querySelector('.ticket-name, td.name');
    if (!el) return '';
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('');
    return norm(own) || norm(el.textContent);
  }

  function listTickets() {
    return [...document.querySelectorAll('div.ticket-unit, tr.ticket-unit, .display-table-row')]
      .map((unit) => ({ unit, name: ticketNameOf(unit), fullText: norm(unit.textContent) }))
      .filter((x) => x.name);
  }

  function findPlus(c) {
    const list = listTickets();
    const isAny = !c.ticketMode || c.ticketMode === '__ANY__';
    const targetList = c.ticketMode === '__CUSTOM__'
      ? kws(c.ticketCustom)
      : (!isAny ? [c.ticketMode] : []);

    if (targetList.length) {
      for (const { unit, name, fullText } of list) {
        if (SOLD_OUT.test(fullText)) continue;
        if (matchAny(name, targetList) || matchAny(fullText, targetList)) {
          const b = unit.querySelector('span.ticket-quantity button.plus, button.plus, .btn-default.plus, [ng-click*="plus"]');
          if (b && !b.disabled) return b;
        }
      }
      return null;
    }

    for (const { unit, name, fullText } of list) {
      if (SOLD_OUT.test(fullText) || WHEELCHAIR.test(name)) continue;
      const b = unit.querySelector('span.ticket-quantity button.plus, button.plus, .btn-default.plus, [ng-click*="plus"]');
      if (b && !b.disabled) return b;
    }
    return null;
  }

  // ---------- 自動填寫購票序號 / 邀請碼 / 問答答案 (選填，無則跳過) ----------
  function fillPresaleOrQuestion(c) {
    const codeStr = (c.presaleCode || '').trim();
    if (!codeStr) return false;

    const inputs = [...document.querySelectorAll('input[type="text"], input:not([type])')]
      .filter((inp) => {
        if (!visible(inp) || inp.disabled || inp.readOnly) return false;
        if (inp.closest('#' + HOST_ID)) return false;
        if (inp.value.trim() === codeStr) return false;

        const attrHint = ((inp.placeholder || '') + ' ' + (inp.name || '') + ' ' + (inp.id || '') + ' ' + (inp.getAttribute('ng-model') || '')).toLowerCase();
        const boxText = norm((inp.closest('.form-group, .control-group, .row, div') || {}).textContent || '');
        return /code|coupon|promo|invite|answer|question|verify|序號|邀請碼|優惠碼|通關|答案|驗證/.test(attrHint) ||
               /序號|邀請碼|優惠碼|通關|答案|請輸入/.test(boxText);
      });

    if (!inputs.length) return false;

    const inp = inputs[0];
    inp.focus();
    inp.value = codeStr;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    inp.dispatchEvent(new Event('blur', { bubbles: true }));

    const box = inp.closest('.form-group, .input-group, .row, div') || document;
    const applyBtn = [...box.querySelectorAll('button, a.btn')]
      .find((b) => visible(b) && !b.disabled && /^(驗證|套用|確認|送出|兌換|Verify|Apply)$/i.test(norm(b.textContent)));
    if (applyBtn) applyBtn.click();

    return true;
  }

  // ---------- 自動填入第 2~4 張同行者姓名 (略過已自動帶入的會員姓名) ----------
  function fillCompanionNames(c) {
    const names = (c.companionNames || []).map((n) => n.trim()).filter(Boolean);
    if (!names.length) return 0;

    const emptyNameInputs = [...document.querySelectorAll('input[type="text"], input:not([type])')]
      .filter((inp) => {
        if (!visible(inp) || inp.disabled || inp.readOnly) return false;
        if (inp.closest('#' + HOST_ID)) return false;
        if (inp.value.trim() !== '') return false; // 已有自動帶入會員名稱的欄位直接跳過

        const attrHint = ((inp.id || '') + ' ' + (inp.name || '') + ' ' + (inp.placeholder || '') + ' ' + (inp.getAttribute('ng-model') || '')).toLowerCase();
        if (/verify|captcha|checkcode|promo|coupon|code|phone|tel|mobile|email|mail|idcard|identity|passport/.test(attrHint)) return false;

        const labelText = norm((inp.closest('.form-group, .control-group, tr, .row, li, div') || {}).textContent || '');
        if (/手機|電話|信箱|email|身分證|護照|序號|優惠|驗證/.test(labelText.toLowerCase())) return false;

        return /name|姓名|持票人|購買人|參加人|attendee/.test(attrHint) || /姓名|持票人|購買人|參加人/.test(labelText);
      });

    let filled = 0;
    emptyNameInputs.forEach((inp, idx) => {
      if (names[idx]) {
        inp.focus();
        inp.value = names[idx];
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        inp.dispatchEvent(new Event('blur', { bubbles: true }));
        filled++;
      }
    });
    return filled;
  }

  // ---------- 尋找並勾選「我已經閱讀並同意 服務條款 與 隱私權政策。」 ----------
  let agreeTryCount = 0;

  function findAgreeCheckbox() {
    const byId = document.getElementById('person_agree_terms');
    if (byId && visible(byId.parentElement || byId)) return byId;

    const allChks = document.querySelectorAll('input[type="checkbox"]');
    for (let i = 0; i < allChks.length; i++) {
      const el = allChks[i];
      const box = el.closest('label, div, p, li') || el.parentElement;
      if (box && visible(box) && /閱讀並同意|服務條款|隱私權/.test(box.textContent)) {
        return el;
      }
    }
    return null;
  }

  function ensureAgreeChecked() {
    const chk = findAgreeCheckbox();
    if (!chk) return false;
    if (chk.checked) return true;

    agreeTryCount++;
    const lbl = document.querySelector('label[for="' + chk.id + '"]') || chk.closest('label');

    if (agreeTryCount % 2 === 1 || !lbl) {
      chk.click();
    } else {
      lbl.click();
    }
    chk.dispatchEvent(new Event('change', { bubbles: true }));
    return chk.checked;
  }

  // ---------- 尋找「下一步 / 確認表單資料」按鈕 ----------
  function findUnlockedNextBtn() {
    const selectors = [
      "button[ng-click='challenge()']",
      "button[ng-click*='challenge']",
      "button[ng-click*='confirm']",
      "button[ng-click*='submit']",
      '.register-new-next-button-area button.btn-primary',
      '.register-new-next-button-area a.btn-primary',
      '.form-actions button.btn-primary',
      '.form-actions a.btn-primary'
    ];
    for (const sel of selectors) {
      const btn = document.querySelector(sel);
      if (btn && visible(btn) && !btn.disabled && !btn.classList.contains('disabled')) {
        return btn;
      }
    }
    const allBtns = [...document.querySelectorAll('button, a.btn, input[type="submit"]')];
    return allBtns.find((b) => {
      if (!visible(b) || b.disabled || b.classList.contains('disabled')) return false;
      const t = norm(b.textContent || b.value);
      return /^(下一步|確認表單資料|確認|完成訂購|送出)$/i.test(t);
    }) || null;
  }

  // ---------- 面板與三階段流程 ----------
  let runId = 0;
  let root = null;

  function initPanel() {
    if (!document.body || document.getElementById(HOST_ID)) return;

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", "Microsoft JhengHei", sans-serif; }
        .panel { width: 320px; max-height: 92vh; overflow-y: auto; background: #fff; color: #222; border: 2px solid #2b6cb0; border-radius: 10px;
                 box-shadow: 0 6px 20px rgba(0,0,0,.35); font-size: 13px; }
        .head { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; position: sticky; top: 0; z-index: 2;
                background: #2b6cb0; color: #fff; border-radius: 8px 8px 0 0; font-weight: bold; font-size: 14px; }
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
        .chk input { width: 15px; height: 15px; accent-color: #2b6cb0; }
        .btns { display: flex; gap: 8px; margin-top: 2px; }
        .btns button { flex: 1; padding: 7px 10px; border-radius: 6px; border: 1px solid #bbb; background: #f3f3f3; cursor: pointer; font-size: 14px; font-weight: bold; }
        .btns .primary { background: #2b6cb0; border-color: #2b6cb0; color: #fff; }
        button:disabled, input:disabled, select:disabled { opacity: .5; cursor: not-allowed; }
        #status { font-size: 12px; color: #333; background: #f6f6f6; border-radius: 6px; padding: 6px 8px; min-height: 32px; word-break: break-all; }
        #where { font-size: 11px; color: #888; }
      </style>
      <div class="panel">
        <div class="head"><span>KKTIX 三階段搶票 v3.7</span><button id="min" title="收合/展開">—</button></div>
        <div class="body" id="body">
          <div id="where"></div>
          <label>開賣時間 (設過去時間=按開始立即執行)
            <input id="time" type="datetime-local" step="1">
          </label>
          <label>票種選擇 (從購票頁自動讀取)
            <span class="row">
              <select id="ticket_sel"></select>
              <button id="reload" title="重新讀取票種">↻</button>
            </span>
            <input id="ticket_custom" class="sub-inp" type="text" placeholder="輸入票種關鍵字，可用逗號分隔 (例: VIP,搖滾)">
          </label>
          <label>購票序號 / 問答答案 (選填，無則自動跳過)
            <input id="presale_code" type="text" placeholder="若需邀請碼/序號/答題請填寫，否則留空">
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
          <label class="chk"><input id="auto_form_submit" type="checkbox" checked> 表單頁勾選同意後自動按確認/下一步</label>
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

    function setBusy(busy) {
      ['#time', '#ticket_sel', '#ticket_custom', '#reload', '#presale_code', '#qty', '#name_2', '#name_3', '#name_4', '#f5', '#start']
        .forEach((s) => { const el = $(s); if (el) el.disabled = busy; });
    }

    const saved = Object.assign({
      time: '',
      ticketMode: '__ANY__',
      ticketCustom: '',
      presaleCode: '',
      quantity: 4,
      companionNames: ['', '', ''],
      reload: true,
      autoFormSubmit: true
    }, loadCfg());

    function toggleCustomInputs() {
      $('#ticket_custom').style.display = $('#ticket_sel').value === '__CUSTOM__' ? 'block' : 'none';
    }

    function refreshTickets() {
      const sel = $('#ticket_sel');
      const want = sel.value || saved.ticketMode || '__ANY__';
      const names = [...new Set(listTickets().map((x) => x.name))];
      if (want && want !== '__ANY__' && want !== '__CUSTOM__' && !names.includes(want)) {
        names.push(want);
      }

      sel.innerHTML = '';
      const anyOpt = document.createElement('option');
      anyOpt.value = '__ANY__';
      anyOpt.textContent = '⚡ 自動選第一個可買票種 (避開身障)';
      sel.appendChild(anyOpt);

      names.forEach((n) => {
        const o = document.createElement('option');
        o.value = n;
        o.textContent = n;
        sel.appendChild(o);
      });

      const optCustom = document.createElement('option');
      optCustom.value = '__CUSTOM__';
      optCustom.textContent = '✏️ 手動輸入關鍵字 (開賣前預填)';
      sel.appendChild(optCustom);

      sel.value = (want === '__ANY__' || want === '__CUSTOM__' || names.includes(want)) ? want : '__ANY__';
      toggleCustomInputs();
    }

    function finish() {
      clearState();
      if (location.hash.includes('kk_auto=1')) {
        history.replaceState(null, '', location.pathname + location.search);
      }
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

    async function runSteps(id, c) {
      const deadline = Date.now() + RETRY_SECONDS * 1000;
      let clicks = 0;
      let stage2NextClicked = false;
      let stage3NextClicked = false;
      agreeTryCount = 0;

      while (id === runId && Date.now() < deadline) {
        const stage = getStage();
        $('#where').textContent = '目前頁面: ' + STAGE_NAME[stage];

        // ================= 【階段 1：我要訂購】 =================
        if (stage === 1) {
          const regBtn = document.querySelector('a[href*="/registrations/new"], a.btn-point');
          if (regBtn && visible(regBtn)) {
            say('階段1：點擊「我要訂購」，進入選擇票種...');
            setState({ mode: 'running', until: Date.now() + 60000 });
            location.href = regBtn.href.split('#')[0] + '#kk_auto=1&qty=' + encodeURIComponent(c.quantity);
            return true;
          }
          await sleep(LOOP_DELAY_MS);
          continue;
        }

        // ================= 【階段 2：選擇票種】 =================
        if (stage === 2) {
          if (fillPresaleOrQuestion(c)) {
            say('階段2：已自動填入購票序號/問答答案...');
            await sleep(250);
            continue;
          }

          if (clicks < c.quantity) {
            const plus = findPlus(c);
            if (plus && !plus.disabled) {
              plus.click();
              clicks++;
              say('階段2：選擇票種 按 + (' + clicks + '/' + c.quantity + ')');
              await sleep(clicks >= c.quantity ? 250 : PLUS_DELAY_MS);
            } else {
              await sleep(LOOP_DELAY_MS);
            }
            continue;
          }

          const chkOnStep2 = findAgreeCheckbox();
          if (chkOnStep2 && !chkOnStep2.checked) {
            ensureAgreeChecked();
            await sleep(AGREE_DELAY_MS);
            continue;
          }

          if (!stage2NextClicked) {
            const next = findUnlockedNextBtn();
            if (next) {
              stage2NextClicked = true;
              setState({ mode: 'running', until: Date.now() + 60000 });
              say('階段2：已選好票種並按下一步，等待進入填寫表單頁...');
              next.click();
              setTimeout(clickCustomConfirmModal, 200);
              await sleep(600);
              continue;
            }
          }
          await sleep(LOOP_DELAY_MS);
          continue;
        }

        // ================= 【階段 3：填寫表單 (填同行者姓名 + 勾選同意條款)】 =================
        if (stage === 3) {
          const filledCount = fillCompanionNames(c);
          if (filledCount > 0) {
            say(`階段3 (表單頁)：已自動填入 ${filledCount} 位同行者姓名...`);
            await sleep(200);
            continue;
          }

          const chk = findAgreeCheckbox();
          if (chk && !chk.checked) {
            ensureAgreeChecked();
            say('階段3 (表單頁)：正在自動勾選「我已經閱讀並同意」...');
            await sleep(AGREE_DELAY_MS);
            continue;
          }

          if (chk && chk.checked) {
            if (!$('#auto_form_submit').checked) {
              say('✅ 階段3：已完成填寫與勾選同意！請確認資料後送出');
              finish();
              return true;
            }
            if (!stage3NextClicked) {
              const finalBtn = findUnlockedNextBtn();
              if (finalBtn) {
                stage3NextClicked = true;
                await sleep(150);
                finalBtn.click();
                setTimeout(clickCustomConfirmModal, 200);
                say('✅ 階段3：已完成填寫、勾選同意並點擊確認表單！');
                finish();
                return true;
              }
            }
          }
          await sleep(LOOP_DELAY_MS);
        }
      }

      if (id === runId) {
        say('等待逾時或已完成操作');
        finish();
      }
      return false;
    }

    async function go(c) {
      const id = ++runId;
      setBusy(true);
      const ok = await countdown(id, new Date(c.time).getTime());
      if (!ok) return;
      setState({ mode: 'running', until: Date.now() + 60000 });
      if (c.reload) {
        location.reload();
        return;
      }
      await runSteps(id, c);
    }

    function readFormCfg() {
      const qty = Math.max(1, Math.min(10, parseInt($('#qty').value, 10) || 4));
      $('#qty').value = qty;
      return {
        time: $('#time').value,
        ticketMode: $('#ticket_sel').value || '__ANY__',
        ticketCustom: $('#ticket_custom').value.trim(),
        presaleCode: $('#presale_code').value.trim(),
        quantity: qty,
        companionNames: [
          $('#name_2').value.trim(),
          $('#name_3').value.trim(),
          $('#name_4').value.trim()
        ],
        reload: $('#f5').checked,
        autoFormSubmit: $('#auto_form_submit').checked
      };
    }

    function start() {
      const c = readFormCfg();
      if (!c.time) return say('請設定開賣時間');
      saveCfg(c);

      if (new Date(c.time).getTime() <= Date.now()) {
        const id = ++runId;
        setBusy(true);
        setState({ mode: 'running', until: Date.now() + 60000 });
        runSteps(id, c);
        return;
      }

      setState({ mode: 'armed', until: new Date(c.time).getTime() + 60000 });
      go(c);
    }

    function cancel() {
      runId++;
      finish();
      say('已取消');
    }

    const fromHash = location.hash.includes('kk_auto=1');
    const hashQty = (location.hash.match(/qty=(\d+)/) || [])[1];
    if (hashQty) saved.quantity = parseInt(hashQty, 10) || 4;

    const st = getState();
    const isRunning = (st && st.mode === 'running' && Date.now() < st.until) || fromHash;
    const isArmed = st && st.mode === 'armed' && saved.time && new Date(saved.time).getTime() > Date.now();
    const cNames = Array.isArray(saved.companionNames) ? saved.companionNames : ['', '', ''];

    $('#where').textContent = '目前頁面: ' + STAGE_NAME[getStage()];
    $('#time').value = isRunning || isArmed ? (saved.time || defaultTime()) : defaultTime();
    $('#ticket_custom').value = saved.ticketCustom || '';
    $('#presale_code').value = saved.presaleCode || '';
    $('#qty').value = saved.quantity || 4;
    $('#name_2').value = cNames[0] || '';
    $('#name_3').value = cNames[1] || '';
    $('#name_4').value = cNames[2] || '';
    $('#f5').checked = saved.reload !== false;
    $('#auto_form_submit').checked = saved.autoFormSubmit !== false;
    refreshTickets();

    $('#ticket_sel').onchange = toggleCustomInputs;
    $('#start').onclick = start;
    $('#cancel').onclick = cancel;
    $('#reload').onclick = () => { refreshTickets(); say('已重新讀取票種'); };
    $('#auto_form_submit').onchange = () => saveCfg(readFormCfg());
    $('#min').onclick = () => {
      const b = $('#body');
      b.style.display = b.style.display === 'none' ? '' : 'none';
    };

    // 常駐偵測：進入階段 3 自動勾選同意，並自動補充票種下拉選單
    setInterval(() => {
      const stg = getStage();
      $('#where').textContent = '目前頁面: ' + STAGE_NAME[stg];
      if (stg === 3) {
        ensureAgreeChecked();
      }
      if (!$('#ticket_sel').disabled && $('#ticket_sel').options.length <= 2 && listTickets().length > 0) {
        refreshTickets();
      }
    }, 400);

    if (isRunning) {
      const id = ++runId;
      setBusy(true);
      runSteps(id, saved);
    } else if (state && state.mode === 'armed' && timeStillValid) {
      go(saved);
    } else {
      clearState();
    }
  }

  initPanel();
  setInterval(initPanel, 600);
})();
