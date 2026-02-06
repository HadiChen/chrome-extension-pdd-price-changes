(() => {
  'use strict';

  const DB_NAME = 'pdd-price-plugin';
  const STORE_NAME = 'basePriceByProduct';
  const DEFAULT_SETTINGS = {
    baseMultiplier: 2,
    coupon: 5,
    singleMultiplier: 1.56,
    formulaMode: 'simple',
    groupFormula: 'base*2+coupon',
    singleFormula: 'group*1.56'
  };
  const HAS_STORAGE =
    typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
  const MODAL_ATTR = 'data-pdd-price-plugin';

  let dbPromise = null;
  const modalState = new WeakMap();

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'productId' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return dbPromise;
  }

  function getRecord(productId) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const req = store.get(productId);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        })
    );
  }

  function putRecord(record) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const req = store.put(record);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        })
    );
  }

  function round2(value) {
    return Math.round(value * 100) / 100;
  }

  function parseNumber(text) {
    if (text === null || text === undefined) return null;
    const match = String(text).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : null;
  }

  function tokenizeExpression(expression) {
    const tokens = [];
    const source = String(expression || '');
    let i = 0;
    let prevType = 'start';

    while (i < source.length) {
      const ch = source[i];
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }

      if (/[0-9.]/.test(ch)) {
        let num = ch;
        let dotCount = ch === '.' ? 1 : 0;
        i += 1;
        while (i < source.length && /[0-9.]/.test(source[i])) {
          if (source[i] === '.') dotCount += 1;
          num += source[i];
          i += 1;
        }
        if (dotCount > 1 || num === '.') {
          return { ok: false, error: '数字格式错误' };
        }
        tokens.push({ type: 'number', value: Number(num) });
        prevType = 'number';
        continue;
      }

      if (/[a-zA-Z_]/.test(ch)) {
        let ident = ch;
        i += 1;
        while (i < source.length && /[a-zA-Z0-9_]/.test(source[i])) {
          ident += source[i];
          i += 1;
        }
        tokens.push({ type: 'identifier', value: ident });
        prevType = 'identifier';
        continue;
      }

      if (ch === '(') {
        tokens.push({ type: 'leftParen', value: ch });
        prevType = 'leftParen';
        i += 1;
        continue;
      }

      if (ch === ')') {
        tokens.push({ type: 'rightParen', value: ch });
        prevType = 'rightParen';
        i += 1;
        continue;
      }

      if ('+-*/'.includes(ch)) {
        const isUnary = ch === '-' && (prevType === 'start' || prevType === 'operator' || prevType === 'leftParen');
        tokens.push({ type: 'operator', value: isUnary ? 'u-' : ch });
        prevType = 'operator';
        i += 1;
        continue;
      }

      return { ok: false, error: `不支持的字符: ${ch}` };
    }

    return { ok: true, tokens };
  }

  function toRpn(tokens) {
    const output = [];
    const stack = [];
    const precedence = { 'u-': 3, '*': 2, '/': 2, '+': 1, '-': 1 };
    const rightAssoc = new Set(['u-']);

    for (const token of tokens) {
      if (token.type === 'number' || token.type === 'identifier') {
        output.push(token);
        continue;
      }

      if (token.type === 'operator') {
        while (stack.length > 0) {
          const top = stack[stack.length - 1];
          if (top.type !== 'operator') break;
          const hasHigherPrecedence = rightAssoc.has(token.value)
            ? precedence[top.value] > precedence[token.value]
            : precedence[top.value] >= precedence[token.value];
          if (!hasHigherPrecedence) break;
          output.push(stack.pop());
        }
        stack.push(token);
        continue;
      }

      if (token.type === 'leftParen') {
        stack.push(token);
        continue;
      }

      if (token.type === 'rightParen') {
        let foundLeft = false;
        while (stack.length > 0) {
          const top = stack.pop();
          if (top.type === 'leftParen') {
            foundLeft = true;
            break;
          }
          output.push(top);
        }
        if (!foundLeft) return { ok: false, error: '括号不匹配' };
      }
    }

    while (stack.length > 0) {
      const top = stack.pop();
      if (top.type === 'leftParen' || top.type === 'rightParen') {
        return { ok: false, error: '括号不匹配' };
      }
      output.push(top);
    }

    return { ok: true, rpn: output };
  }

  function evaluateRpn(rpn, variables) {
    const stack = [];
    for (const token of rpn) {
      if (token.type === 'number') {
        stack.push(token.value);
        continue;
      }

      if (token.type === 'identifier') {
        if (!Object.prototype.hasOwnProperty.call(variables, token.value)) {
          return { ok: false, error: `不支持的变量: ${token.value}` };
        }
        stack.push(Number(variables[token.value]));
        continue;
      }

      if (token.type === 'operator') {
        if (token.value === 'u-') {
          if (stack.length < 1) return { ok: false, error: '公式不完整' };
          const value = stack.pop();
          stack.push(-value);
          continue;
        }
        if (stack.length < 2) return { ok: false, error: '公式不完整' };
        const b = stack.pop();
        const a = stack.pop();
        if (token.value === '/' && b === 0) {
          return { ok: false, error: '除数不能为 0' };
        }
        switch (token.value) {
          case '+':
            stack.push(a + b);
            break;
          case '-':
            stack.push(a - b);
            break;
          case '*':
            stack.push(a * b);
            break;
          case '/':
            stack.push(a / b);
            break;
          default:
            return { ok: false, error: '未知运算符' };
        }
      }
    }

    if (stack.length !== 1) return { ok: false, error: '公式不完整' };
    const value = stack[0];
    if (!Number.isFinite(value)) return { ok: false, error: '计算结果无效' };
    return { ok: true, value };
  }

  function compileExpression(expression, allowedVars) {
    const source = String(expression || '').trim();
    if (!source) return { ok: false, error: '公式不能为空' };
    const tokenized = tokenizeExpression(source);
    if (!tokenized.ok) return tokenized;
    for (const token of tokenized.tokens) {
      if (token.type === 'identifier' && !allowedVars.includes(token.value)) {
        return { ok: false, error: `不支持的变量: ${token.value}` };
      }
    }
    const rpnResult = toRpn(tokenized.tokens);
    if (!rpnResult.ok) return rpnResult;
    return { ok: true, rpn: rpnResult.rpn };
  }

  function validateCustomFormulas(settings) {
    if (settings.formulaMode !== 'custom') return { ok: true };
    const groupCompiled = compileExpression(settings.groupFormula, ['base', 'coupon']);
    if (!groupCompiled.ok) return { ok: false, groupError: groupCompiled.error };
    const groupEval = evaluateRpn(groupCompiled.rpn, { base: 1, coupon: 1 });
    if (!groupEval.ok) return { ok: false, groupError: groupEval.error };
    const singleCompiled = compileExpression(settings.singleFormula, ['base', 'coupon', 'group']);
    if (!singleCompiled.ok) return { ok: false, singleError: singleCompiled.error };
    const singleEval = evaluateRpn(singleCompiled.rpn, { base: 1, coupon: 1, group: 1 });
    if (!singleEval.ok) return { ok: false, singleError: singleEval.error };
    return { ok: true, compiled: { group: groupCompiled.rpn, single: singleCompiled.rpn } };
  }

  function computePrices(basePrice, settings, compiled) {
    if (settings.formulaMode !== 'custom') {
      const group = round2(basePrice * settings.baseMultiplier + settings.coupon);
      const single = round2(group * settings.singleMultiplier);
      return { ok: true, group, single };
    }

    const groupResult = evaluateRpn(compiled.group, {
      base: basePrice,
      coupon: settings.coupon
    });
    if (!groupResult.ok) return groupResult;
    const groupValue = groupResult.value;

    const singleResult = evaluateRpn(compiled.single, {
      base: basePrice,
      coupon: settings.coupon,
      group: groupValue
    });
    if (!singleResult.ok) return singleResult;

    return {
      ok: true,
      group: round2(groupValue),
      single: round2(singleResult.value)
    };
  }

  function normalizeSettings(raw) {
    const baseMultiplier = parseNumber(raw && raw.baseMultiplier);
    const coupon = parseNumber(raw && raw.coupon);
    const singleMultiplier = parseNumber(raw && raw.singleMultiplier);
    const formulaMode = raw && raw.formulaMode === 'custom' ? 'custom' : 'simple';
    const groupFormula =
      raw && typeof raw.groupFormula === 'string' && raw.groupFormula.trim()
        ? raw.groupFormula.trim()
        : DEFAULT_SETTINGS.groupFormula;
    const singleFormula =
      raw && typeof raw.singleFormula === 'string' && raw.singleFormula.trim()
        ? raw.singleFormula.trim()
        : DEFAULT_SETTINGS.singleFormula;

    return {
      baseMultiplier: Number.isFinite(baseMultiplier)
        ? baseMultiplier
        : DEFAULT_SETTINGS.baseMultiplier,
      coupon: Number.isFinite(coupon) ? coupon : DEFAULT_SETTINGS.coupon,
      singleMultiplier: Number.isFinite(singleMultiplier)
        ? singleMultiplier
        : DEFAULT_SETTINGS.singleMultiplier,
      formulaMode,
      groupFormula,
      singleFormula
    };
  }

  function loadSettingsFromStorage() {
    if (!HAS_STORAGE) return Promise.resolve({ ...DEFAULT_SETTINGS });
    return chrome.storage.local
      .get([
        'pddpp.baseMultiplier',
        'pddpp.coupon',
        'pddpp.singleMultiplier',
        'pddpp.formulaMode',
        'pddpp.groupFormula',
        'pddpp.singleFormula'
      ])
      .then((items) =>
        normalizeSettings({
          baseMultiplier: items['pddpp.baseMultiplier'],
          coupon: items['pddpp.coupon'],
          singleMultiplier: items['pddpp.singleMultiplier'],
          formulaMode: items['pddpp.formulaMode'],
          groupFormula: items['pddpp.groupFormula'],
          singleFormula: items['pddpp.singleFormula']
        })
      )
      .catch(() => ({ ...DEFAULT_SETTINGS }));
  }

  function saveSettingsToStorage(settings) {
    if (!HAS_STORAGE) return Promise.resolve();
    return chrome.storage.local.set({
      'pddpp.baseMultiplier': settings.baseMultiplier,
      'pddpp.coupon': settings.coupon,
      'pddpp.singleMultiplier': settings.singleMultiplier,
      'pddpp.formulaMode': settings.formulaMode,
      'pddpp.groupFormula': settings.groupFormula,
      'pddpp.singleFormula': settings.singleFormula
    });
  }

  function debounce(fn, wait) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  }

  function setNativeValue(element, value) {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    ).set;
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function isPriceModal(modal) {
    if (!modal) return false;
    if (!modal.querySelector('[data-testid="beast-core-table-middle-body"]')) return false;
    const text = modal.textContent || '';
    return text.includes('修改价格');
  }

  function findPriceModal() {
    const modals = document.querySelectorAll('[data-testid="beast-core-modal"]');
    for (const modal of modals) {
      if (isPriceModal(modal)) return modal;
    }
    return null;
  }

  function findProductId(modal) {
    const tracking = modal.querySelector('[data-tracking-params*="goods_id="]');
    if (tracking) {
      const params = tracking.getAttribute('data-tracking-params') || '';
      const match = params.match(/goods_id=(\d+)/);
      if (match) return match[1];
    }

    const text = modal.textContent || '';
    const match = text.match(/ID:\s*(\d+)/);
    return match ? match[1] : null;
  }

  function findScrollContainer(modal) {
    const body = modal.querySelector('[data-testid="beast-core-table-middle-body"]');
    if (!body) return null;
    const scroll = body.querySelector(
      'div[style*="overflow-y: scroll"], div[style*="overflow-y:scroll"], div[style*="overflow-y"]'
    );
    return scroll || body;
  }

  function extractSkuId(row) {
    const skuTitle = row.querySelector('[id^="price-sku-title-"]');
    if (skuTitle) {
      const id = skuTitle.id.replace('price-sku-title-', '');
      if (id) return id;
    }
    const text = row.textContent || '';
    const match = text.match(/规格ID:\s*(\d+)/);
    return match ? match[1] : null;
  }

  function extractCurrentGroupPrice(row) {
    const tds = row.querySelectorAll('[data-testid="beast-core-table-td"]');
    if (tds.length < 2) return null;
    return parseNumber(tds[1].textContent);
  }

  function getGroupInput(row, skuId) {
    return row.querySelector(
      `[id="groupPrice${skuId}"] input[data-testid="beast-core-inputNumber-htmlInput"]`
    );
  }

  function getSingleInput(row, skuId) {
    return row.querySelector(
      `[id="singlePrice${skuId}"] input[data-testid="beast-core-inputNumber-htmlInput"]`
    );
  }

  function collectRows(container) {
    return Array.from(
      container.querySelectorAll(
        'tbody[data-testid="beast-core-table-middle-tbody"] tr[data-testid="beast-core-table-body-tr"]'
      )
    );
  }

  function ensureBaseHint(row, skuId, basePrice) {
    const tds = row.querySelectorAll('[data-testid="beast-core-table-td"]');
    if (tds.length < 3) return;
    const cell = tds[2];
    const existing = cell.querySelector('.pddpp-base-hint');
    const hint = existing || document.createElement('div');
    hint.className = 'pddpp-base-hint';
    hint.textContent = `进货价：${basePrice.toFixed(2)}`;
    if (!existing) {
      const groupItem = cell.querySelector(`[id="groupPrice${skuId}"]`);
      if (groupItem && groupItem.nextSibling) {
        cell.insertBefore(hint, groupItem.nextSibling);
      } else {
        cell.appendChild(hint);
      }
    }
  }

  function processRows(container, basePrices, settings, compiled, processed, summary) {
    const rows = collectRows(container);
    for (const row of rows) {
      const skuId = extractSkuId(row);
      if (!skuId) continue;
      if (processed && processed.has(skuId)) continue;

      const currentGroup = extractCurrentGroupPrice(row);
      if (!basePrices[skuId] && Number.isFinite(currentGroup)) {
        basePrices[skuId] = round2(currentGroup / 1.08);
      }

      const basePrice = Number(basePrices[skuId]);
      if (!Number.isFinite(basePrice)) continue;

      const result = computePrices(basePrice, settings, compiled);
      if (!result.ok) {
        throw new Error(result.error || '公式计算失败');
      }
      const newGroup = result.group;
      const newSingle = result.single;

      const groupInput = getGroupInput(row, skuId);
      if (groupInput) setNativeValue(groupInput, newGroup.toFixed(2));

      const singleInput = getSingleInput(row, skuId);
      if (singleInput) setNativeValue(singleInput, newSingle.toFixed(2));

      ensureBaseHint(row, skuId, basePrice);

      if (summary) {
        summary.count += 1;
        summary.total += basePrice;
      }

      if (processed) processed.add(skuId);
    }
  }

  function processBaseOnly(container, basePrices, processed, summary) {
    const rows = collectRows(container);
    for (const row of rows) {
      const skuId = extractSkuId(row);
      if (!skuId) continue;
      if (processed && processed.has(skuId)) continue;
      const currentGroup = extractCurrentGroupPrice(row);
      if (!basePrices[skuId] && Number.isFinite(currentGroup)) {
        basePrices[skuId] = round2(currentGroup / 1.08);
      }
      const basePrice = Number(basePrices[skuId]);
      if (!Number.isFinite(basePrice)) continue;
      ensureBaseHint(row, skuId, basePrice);
      if (summary) {
        summary.count += 1;
        summary.total += basePrice;
      }
      if (processed) processed.add(skuId);
    }
  }

  function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function processWithVirtualScroll(scrollContainer, basePrices, settings, compiled, summary) {
    const processed = new Set();
    const originalScrollTop = scrollContainer.scrollTop;
    let lastScrollTop = -1;

    for (let i = 0; i < 200; i += 1) {
      processRows(scrollContainer, basePrices, settings, compiled, processed, summary);

      const maxScroll = scrollContainer.scrollHeight - scrollContainer.clientHeight;
      if (maxScroll <= 0 || scrollContainer.scrollTop >= maxScroll - 1) break;
      if (scrollContainer.scrollTop === lastScrollTop) break;

      lastScrollTop = scrollContainer.scrollTop;
      scrollContainer.scrollTop = Math.min(
        scrollContainer.scrollTop + scrollContainer.clientHeight,
        maxScroll
      );
      await nextFrame();
      await delay(50);
    }

    scrollContainer.scrollTop = originalScrollTop;
  }

  async function processBaseWithVirtualScroll(scrollContainer, basePrices, summary) {
    const processed = new Set();
    const originalScrollTop = scrollContainer.scrollTop;
    let lastScrollTop = -1;

    for (let i = 0; i < 200; i += 1) {
      processBaseOnly(scrollContainer, basePrices, processed, summary);

      const maxScroll = scrollContainer.scrollHeight - scrollContainer.clientHeight;
      if (maxScroll <= 0 || scrollContainer.scrollTop >= maxScroll - 1) break;
      if (scrollContainer.scrollTop === lastScrollTop) break;

      lastScrollTop = scrollContainer.scrollTop;
      scrollContainer.scrollTop = Math.min(
        scrollContainer.scrollTop + scrollContainer.clientHeight,
        maxScroll
      );
      await nextFrame();
      await delay(50);
    }

    scrollContainer.scrollTop = originalScrollTop;
  }

  async function precomputeBasePrices(modal) {
    const productId = findProductId(modal);
    if (!productId) return;
    const record = (await getRecord(productId)) || {
      productId,
      basePrices: {},
      updatedAt: 0
    };
    const basePrices = record.basePrices || {};
    const summary = { count: 0, total: 0 };
    const scrollContainer = findScrollContainer(modal);
    if (scrollContainer) {
      await processBaseWithVirtualScroll(scrollContainer, basePrices, summary);
    } else {
      processBaseOnly(modal, basePrices, null, summary);
    }
    record.basePrices = basePrices;
    record.updatedAt = Date.now();
    await putRecord(record);
    modalState.set(modal, summary);
    const toolbar = modal.querySelector('.pddpp-toolbar');
    if (toolbar && summary.count > 0) {
      const avg = summary.total / summary.count;
      setToolbarBaseInfo(toolbar, `已计算进货价（${summary.count}条），平均：${avg.toFixed(2)}`);
    }
  }

  async function recalcForModal(modal, settings) {
    if (!modal || modal.dataset.pddppBusy === '1') return { ok: false };
    if (!document.body.contains(modal)) return { ok: false };

    modal.dataset.pddppBusy = '1';
    try {
      const productId = findProductId(modal);
      if (!productId) return { ok: false, message: '未检测到商品ID' };

      const resolvedSettings = normalizeSettings(
        settings || (await loadSettingsFromStorage())
      );

      const record = (await getRecord(productId)) || {
        productId,
        basePrices: {},
        updatedAt: 0
      };
      const basePrices = record.basePrices || {};

      const validation = validateCustomFormulas(resolvedSettings);
      if (!validation.ok) {
        const message = validation.groupError
          ? `拼单价公式错误：${validation.groupError}`
          : `单买价公式错误：${validation.singleError}`;
        return { ok: false, message };
      }

      const scrollContainer = findScrollContainer(modal);
      const summary = { count: 0, total: 0 };
      try {
        if (scrollContainer) {
          await processWithVirtualScroll(
            scrollContainer,
            basePrices,
            resolvedSettings,
            validation.compiled || null,
            summary
          );
        } else {
          processRows(
            modal,
            basePrices,
            resolvedSettings,
            validation.compiled || null,
            null,
            summary
          );
        }
      } catch (error) {
        return { ok: false, message: error && error.message ? error.message : '公式计算失败' };
      }

      record.basePrices = basePrices;
      record.updatedAt = Date.now();
      await putRecord(record);

      modalState.set(modal, summary);

      return { ok: true };
    } finally {
      delete modal.dataset.pddppBusy;
    }
  }

  function createInput(field, defaultValue, extraClass) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = extraClass ? `pddpp-input ${extraClass}` : 'pddpp-input';
    input.dataset.field = field;
    input.value = String(defaultValue);
    return input;
  }

  function createSpan(text, className) {
    const span = document.createElement('span');
    if (className) span.className = className;
    span.textContent = text;
    return span;
  }

  function readSettingsFromToolbar(toolbar) {
    const getValue = (field) => {
      const input = toolbar.querySelector(`[data-field="${field}"]`);
      return input ? parseNumber(input.value) : null;
    };
    const getText = (field) => {
      const input = toolbar.querySelector(`[data-field="${field}"]`);
      return input ? input.value : '';
    };
    const modeInput = toolbar.querySelector('input[name="pddpp-formula-mode"]:checked');
    const formulaMode = modeInput ? modeInput.value : 'simple';

    return normalizeSettings({
      baseMultiplier: getValue('baseMultiplier'),
      coupon: getValue('coupon'),
      singleMultiplier: getValue('singleMultiplier'),
      formulaMode,
      groupFormula: getText('groupFormula'),
      singleFormula: getText('singleFormula')
    });
  }

  function setToolbarInputs(toolbar, settings) {
    const fields = ['baseMultiplier', 'coupon', 'singleMultiplier', 'groupFormula', 'singleFormula'];
    fields.forEach((field) => {
      const input = toolbar.querySelector(`[data-field="${field}"]`);
      if (!input) return;
      input.value = String(settings[field]);
    });
    const modeInput = toolbar.querySelector(
      `input[name="pddpp-formula-mode"][value="${settings.formulaMode}"]`
    );
    if (modeInput) modeInput.checked = true;
  }

  function setToolbarMode(toolbar, settings) {
    const simpleSection = toolbar.querySelector('.pddpp-section-simple');
    const customSection = toolbar.querySelector('.pddpp-section-custom');
    const isCustom = settings.formulaMode === 'custom';
    if (simpleSection) simpleSection.style.display = isCustom ? 'none' : 'block';
    if (customSection) customSection.style.display = isCustom ? 'block' : 'none';
  }

  function updateRadioUI(toolbar) {
    const labels = toolbar.querySelectorAll('.pddpp-radio');
    labels.forEach((label) => {
      const input = label.querySelector('input[type="radio"]');
      if (input && input.checked) {
        label.classList.add('is-active');
      } else {
        label.classList.remove('is-active');
      }
    });
  }

  function setToolbarError(toolbar, message) {
    const errorEl = toolbar.querySelector('.pddpp-error');
    if (!errorEl) return;
    errorEl.textContent = message || '';
    errorEl.style.display = message ? 'block' : 'none';
  }

  function setToolbarBaseInfo(toolbar, info) {
    const infoEl = toolbar.querySelector('.pddpp-base-info');
    if (!infoEl) return;
    infoEl.textContent = info || '';
    infoEl.style.display = info ? 'block' : 'none';
  }

  function validateToolbar(toolbar) {
    const settings = readSettingsFromToolbar(toolbar);
    if (settings.formulaMode !== 'custom') {
      setToolbarError(toolbar, '');
      const button = toolbar.querySelector('.pddpp-button');
      if (button) button.disabled = false;
      return { ok: true, settings };
    }
    const validation = validateCustomFormulas(settings);
    const button = toolbar.querySelector('.pddpp-button');
    if (!validation.ok) {
      const message = validation.groupError
        ? `拼单价公式错误：${validation.groupError}`
        : `单买价公式错误：${validation.singleError}`;
      setToolbarError(toolbar, message);
      if (button) button.disabled = true;
      return { ok: false, settings };
    }
    setToolbarError(toolbar, '');
    if (button) button.disabled = false;
    return { ok: true, settings };
  }

  function buildToolbar(modal) {
    if (modal.querySelector('.pddpp-toolbar')) return;

    const wrapper = document.createElement('div');
    wrapper.className = 'pddpp-toolbar pddpp-panel';

    const header = document.createElement('div');
    header.className = 'pddpp-panel-header';
    const title = document.createElement('div');
    title.className = 'pddpp-panel-title';
    title.textContent = '批量改价（插件）';
    const tag = document.createElement('span');
    tag.className = 'pddpp-panel-tag';
    tag.textContent = '注入';
    header.append(title, tag);

    const modeRow = document.createElement('div');
    modeRow.className = 'pddpp-mode';
    const modeLabel = document.createElement('span');
    modeLabel.className = 'pddpp-field-label';
    modeLabel.textContent = '模式';
    const modeControl = document.createElement('div');
    modeControl.className = 'pddpp-mode-control';
    const simpleOption = document.createElement('label');
    simpleOption.className = 'pddpp-radio';
    const simpleRadio = document.createElement('input');
    simpleRadio.type = 'radio';
    simpleRadio.name = 'pddpp-formula-mode';
    simpleRadio.value = 'simple';
    simpleRadio.checked = true;
    simpleOption.append(simpleRadio, createSpan('标准公式', 'pddpp-radio-label'));
    const customOption = document.createElement('label');
    customOption.className = 'pddpp-radio';
    const customRadio = document.createElement('input');
    customRadio.type = 'radio';
    customRadio.name = 'pddpp-formula-mode';
    customRadio.value = 'custom';
    customOption.append(customRadio, createSpan('自定义公式', 'pddpp-radio-label'));
    modeControl.append(simpleOption, customOption);
    modeRow.append(modeLabel, modeControl);

    const simpleSection = document.createElement('div');
    simpleSection.className = 'pddpp-section pddpp-section-simple';

    const field1 = document.createElement('div');
    field1.className = 'pddpp-field';
    const label1 = document.createElement('span');
    label1.className = 'pddpp-field-label';
    label1.textContent = '公式一';
    const control1 = document.createElement('div');
    control1.className = 'pddpp-field-control';
    control1.append(
      createSpan('进货价', 'pddpp-inline-label'),
      createSpan('×', 'pddpp-operator'),
      createInput('baseMultiplier', DEFAULT_SETTINGS.baseMultiplier)
    );
    control1.append(
      createSpan('+', 'pddpp-operator'),
      createSpan('优惠券', 'pddpp-inline-label'),
      createInput('coupon', DEFAULT_SETTINGS.coupon)
    );
    control1.append(createSpan('=', 'pddpp-operator'));
    control1.append(createSpan('改后拼单价', 'pddpp-inline-label'));
    field1.append(label1, control1);

    const field2 = document.createElement('div');
    field2.className = 'pddpp-field';
    const label2 = document.createElement('span');
    label2.className = 'pddpp-field-label';
    label2.textContent = '公式二';
    const control2 = document.createElement('div');
    control2.className = 'pddpp-field-control';
    control2.append(
      createSpan('改后拼单价', 'pddpp-inline-label'),
      createSpan('×', 'pddpp-operator'),
      createInput('singleMultiplier', DEFAULT_SETTINGS.singleMultiplier),
      createSpan('=', 'pddpp-operator'),
      createSpan('改后单买价', 'pddpp-inline-label')
    );
    field2.append(label2, control2);

    simpleSection.append(field1, field2);

    const customSection = document.createElement('div');
    customSection.className = 'pddpp-section pddpp-section-custom';

    const customField1 = document.createElement('div');
    customField1.className = 'pddpp-field';
    const customLabel1 = document.createElement('span');
    customLabel1.className = 'pddpp-field-label';
    customLabel1.textContent = '拼单价';
    const customControl1 = document.createElement('div');
    customControl1.className = 'pddpp-field-control';
    customControl1.append(
      createInput('groupFormula', DEFAULT_SETTINGS.groupFormula, 'pddpp-input-wide')
    );
    customField1.append(customLabel1, customControl1);

    const customField2 = document.createElement('div');
    customField2.className = 'pddpp-field';
    const customLabel2 = document.createElement('span');
    customLabel2.className = 'pddpp-field-label';
    customLabel2.textContent = '单买价';
    const customControl2 = document.createElement('div');
    customControl2.className = 'pddpp-field-control';
    customControl2.append(
      createInput('singleFormula', DEFAULT_SETTINGS.singleFormula, 'pddpp-input-wide')
    );
    customField2.append(customLabel2, customControl2);

    const customHelp = document.createElement('div');
    customHelp.className = 'pddpp-help';
    customHelp.textContent = '可用变量：base(进货价) / coupon(优惠券) / group(改后拼单价)';

    customSection.append(customField1, customField2, customHelp);

    const actions = document.createElement('div');
    actions.className = 'pddpp-actions';

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'pddpp-button';
    button.textContent = '确认修改价格';

    const hint = document.createElement('span');
    hint.className = 'pddpp-hint';
    hint.textContent = '首次打开会记录进货价';

    const error = document.createElement('div');
    error.className = 'pddpp-error';

    actions.append(button, hint);

    const baseInfo = document.createElement('div');
    baseInfo.className = 'pddpp-base-info';

    wrapper.append(header, modeRow, simpleSection, customSection, actions, baseInfo, error);

    const table = modal.querySelector('[data-testid="beast-core-table"]');
    if (table && table.parentElement) {
      table.parentElement.insertBefore(wrapper, table);
    } else {
      const body = modal.querySelector('[data-testid="beast-core-modal-body"]');
      if (body) body.prepend(wrapper);
    }

    const debouncedSave = debounce((settings) => {
      saveSettingsToStorage(settings);
    }, 300);

    const handleChange = () => {
      const settings = readSettingsFromToolbar(wrapper);
      debouncedSave(settings);
      setToolbarMode(wrapper, settings);
      updateRadioUI(wrapper);
      validateToolbar(wrapper);
    };

    wrapper.querySelectorAll('input').forEach((input) => {
      const eventType = input.type === 'radio' ? 'change' : 'input';
      input.addEventListener(eventType, handleChange);
    });

    button.addEventListener('click', () => {
      const validation = validateToolbar(wrapper);
      const settings = validation.settings;
      setToolbarInputs(wrapper, settings);
      setToolbarMode(wrapper, settings);
      saveSettingsToStorage(settings);
      if (!validation.ok) return;
      recalcForModal(modal, settings).then((result) => {
        if (result && result.ok) {
          setToolbarError(wrapper, '');
          const summary = modalState.get(modal);
          if (summary && summary.count > 0) {
            const avg = summary.total / summary.count;
            setToolbarBaseInfo(wrapper, `已计算进货价（${summary.count}条），平均：${avg.toFixed(2)}`);
          } else {
            setToolbarBaseInfo(wrapper, '');
          }
        } else if (result && result.message) {
          setToolbarError(wrapper, result.message);
        }
      });
    });

    loadSettingsFromStorage().then((settings) => {
      setToolbarInputs(wrapper, settings);
      setToolbarMode(wrapper, settings);
      updateRadioUI(wrapper);
      validateToolbar(wrapper);
      const summary = modalState.get(modal);
      if (summary && summary.count > 0) {
        const avg = summary.total / summary.count;
        setToolbarBaseInfo(wrapper, `已计算进货价（${summary.count}条），平均：${avg.toFixed(2)}`);
      } else {
        setToolbarBaseInfo(wrapper, '');
      }
    });
  }

  function setupModal(modal) {
    if (!modal || modal.getAttribute(MODAL_ATTR) === '1') return;
    modal.setAttribute(MODAL_ATTR, '1');
    buildToolbar(modal);
    precomputeBasePrices(modal);
  }

  function observeModals() {
    const observer = new MutationObserver(() => {
      const modal = findPriceModal();
      if (modal) setupModal(modal);
    });

    observer.observe(document.body, { childList: true, subtree: true });

    const modal = findPriceModal();
    if (modal) setupModal(modal);
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== 'PDDPP_APPLY') return false;

    const modal = findPriceModal();
    if (!modal) {
      sendResponse({ ok: false, message: '未检测到改价弹窗' });
      return false;
    }

    recalcForModal(modal, message.payload)
      .then((result) => {
        const toolbar = modal.querySelector('.pddpp-toolbar');
        if (toolbar && message.payload) {
          const nextSettings = normalizeSettings(message.payload);
          setToolbarInputs(toolbar, nextSettings);
          setToolbarMode(toolbar, nextSettings);
          updateRadioUI(toolbar);
          validateToolbar(toolbar);
        }
        if (result && result.ok && toolbar) {
          const summary = modalState.get(modal);
          if (summary && summary.count > 0) {
            const avg = summary.total / summary.count;
            setToolbarBaseInfo(toolbar, `已计算进货价（${summary.count}条），平均：${avg.toFixed(2)}`);
          }
        }
        sendResponse(result && result.ok ? { ok: true } : result);
      })
      .catch(() => {
        sendResponse({ ok: false, message: '修改失败' });
      });

    return true;
  });

  if (HAS_STORAGE && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const modal = findPriceModal();
      if (!modal) return;
      const toolbar = modal.querySelector('.pddpp-toolbar');
      if (!toolbar) return;

      loadSettingsFromStorage().then((settings) => {
        setToolbarInputs(toolbar, settings);
        setToolbarMode(toolbar, settings);
        updateRadioUI(toolbar);
        validateToolbar(toolbar);
        const summary = modalState.get(modal);
        if (summary && summary.count > 0) {
          const avg = summary.total / summary.count;
          setToolbarBaseInfo(toolbar, `已计算进货价（${summary.count}条），平均：${avg.toFixed(2)}`);
        }
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', observeModals);
  } else {
    observeModals();
  }
})();
