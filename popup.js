const DEFAULTS = {
  baseMultiplier: 2,
  coupon: 5,
  singleMultiplier: 1.56,
  formulaMode: 'simple',
  groupFormula: 'base*2+coupon',
  singleFormula: 'group*1.56'
};
const HAS_STORAGE =
  typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;

const statusEl = document.getElementById('status');
const errorEl = document.getElementById('formulaError');
const applyBtn = document.getElementById('apply');
const inputs = Array.from(document.querySelectorAll('.popup-input'));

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
  return { ok: true };
}

function setStatus(message, type) {
  statusEl.textContent = message || '';
  statusEl.classList.remove('error', 'success');
  if (type) statusEl.classList.add(type);
}

function setFormulaError(message) {
  errorEl.textContent = message || '';
  errorEl.style.display = message ? 'block' : 'none';
}

function normalizeSettings(raw) {
  const baseMultiplier = parseNumber(raw && raw.baseMultiplier);
  const coupon = parseNumber(raw && raw.coupon);
  const singleMultiplier = parseNumber(raw && raw.singleMultiplier);
  const formulaMode = raw && raw.formulaMode === 'custom' ? 'custom' : 'simple';
  const groupFormula =
    raw && typeof raw.groupFormula === 'string' && raw.groupFormula.trim()
      ? raw.groupFormula.trim()
      : DEFAULTS.groupFormula;
  const singleFormula =
    raw && typeof raw.singleFormula === 'string' && raw.singleFormula.trim()
      ? raw.singleFormula.trim()
      : DEFAULTS.singleFormula;

  return {
    baseMultiplier: Number.isFinite(baseMultiplier)
      ? baseMultiplier
      : DEFAULTS.baseMultiplier,
    coupon: Number.isFinite(coupon) ? coupon : DEFAULTS.coupon,
    singleMultiplier: Number.isFinite(singleMultiplier)
      ? singleMultiplier
      : DEFAULTS.singleMultiplier,
    formulaMode,
    groupFormula,
    singleFormula
  };
}

function getInputValue(field) {
  const el = document.querySelector(`[data-field="${field}"]`);
  const parsed = parseNumber(el ? el.value : null);
  return Number.isFinite(parsed) ? parsed : DEFAULTS[field];
}

function getTextValue(field) {
  const el = document.querySelector(`[data-field="${field}"]`);
  return el ? el.value : '';
}

function getSelectedMode() {
  const el = document.querySelector('input[name="pddpp-formula-mode"]:checked');
  return el ? el.value : 'simple';
}

function getSettingsFromInputs() {
  return normalizeSettings({
    baseMultiplier: getInputValue('baseMultiplier'),
    coupon: getInputValue('coupon'),
    singleMultiplier: getInputValue('singleMultiplier'),
    formulaMode: getSelectedMode(),
    groupFormula: getTextValue('groupFormula'),
    singleFormula: getTextValue('singleFormula')
  });
}

function setInputs(settings) {
  inputs.forEach((input) => {
    const field = input.dataset.field;
    if (!field) return;
    const value = settings[field];
    if (value !== undefined && value !== null) {
      input.value = String(value);
    }
  });
  const modeInput = document.querySelector(
    `input[name="pddpp-formula-mode"][value="${settings.formulaMode}"]`
  );
  if (modeInput) modeInput.checked = true;
}

function updateModeUI(settings) {
  const simpleSection = document.querySelector('.section-simple');
  const customSection = document.querySelector('.section-custom');
  if (simpleSection) simpleSection.style.display = settings.formulaMode === 'custom' ? 'none' : 'block';
  if (customSection) customSection.style.display = settings.formulaMode === 'custom' ? 'block' : 'none';
}

function validateAndToggle(settings) {
  if (settings.formulaMode !== 'custom') {
    setFormulaError('');
    applyBtn.disabled = false;
    return true;
  }
  const validation = validateCustomFormulas(settings);
  if (!validation.ok) {
    const message = validation.groupError
      ? `拼单价公式错误：${validation.groupError}`
      : `单买价公式错误：${validation.singleError}`;
    setFormulaError(message);
    applyBtn.disabled = true;
    return false;
  }
  setFormulaError('');
  applyBtn.disabled = false;
  return true;
}

function saveSettings(settings) {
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

function loadSettings() {
  if (!HAS_STORAGE) return Promise.resolve({ ...DEFAULTS });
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
    );
}

function handleInputChange() {
  const settings = getSettingsFromInputs();
  updateModeUI(settings);
  validateAndToggle(settings);
  saveSettings(settings);
}

inputs.forEach((input) => {
  input.addEventListener('input', handleInputChange);
});

document.querySelectorAll('input[name="pddpp-formula-mode"]').forEach((input) => {
  input.addEventListener('change', handleInputChange);
});

applyBtn.addEventListener('click', async () => {
  setStatus('正在应用...', null);
  applyBtn.disabled = true;

  try {
    const settings = getSettingsFromInputs();
    updateModeUI(settings);
    if (!validateAndToggle(settings)) {
      setStatus('公式有误，请修正后再试', 'error');
      applyBtn.disabled = true;
      return;
    }
    await saveSettings(settings);

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) {
      setStatus('未找到当前页面', 'error');
      applyBtn.disabled = false;
      return;
    }

    chrome.tabs.sendMessage(
      tab.id,
      { type: 'PDDPP_APPLY', payload: settings },
      (response) => {
        if (chrome.runtime.lastError) {
          setStatus('未检测到改价弹窗', 'error');
          applyBtn.disabled = false;
          return;
        }

        if (response && response.ok) {
          setStatus('已应用改价', 'success');
        } else {
          setStatus((response && response.message) || '未检测到改价弹窗', 'error');
        }
        applyBtn.disabled = false;
      }
    );
  } catch (error) {
    setStatus('应用失败', 'error');
    applyBtn.disabled = false;
  }
});

setInputs(DEFAULTS);
updateModeUI(DEFAULTS);
validateAndToggle(DEFAULTS);
loadSettings()
  .then((settings) => {
    setInputs(settings);
    updateModeUI(settings);
    validateAndToggle(settings);
  })
  .catch(() => {});
