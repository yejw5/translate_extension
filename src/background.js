/**
 * Service Worker：
 * - 保管 API Key，代理所有大模型请求（页面脚本拿不到密钥）
 * - 缓存命中/写入
 * - 快捷键、右键菜单、content script 注入
 */
import { getSettings, saveSettings, DEFAULT_SETTINGS } from './lib/config.js';
import { LANGUAGES, TARGET_LANGUAGES } from './lib/langs.js';
import { translateBatch, testConnection } from './lib/translator.js';
import { cacheKey, cacheGetMany, cacheSetMany, cacheClear, cacheStats } from './lib/cache.js';

const MENU_ID = 'bt-translate-page';
const MENU_SEL_TRANSLATE = 'bt-translate-selection';
const MENU_SEL_SKIP = 'bt-skip-selection';

chrome.runtime.onInstalled.addListener(async (details) => {
  const ignore = () => void chrome.runtime.lastError;
  chrome.contextMenus.create(
    { id: MENU_ID, title: '对照翻译：翻译本页 / 恢复原文', contexts: ['page', 'selection'] },
    ignore
  );
  chrome.contextMenus.create(
    { id: MENU_SEL_TRANSLATE, title: '翻译选中的段落', contexts: ['selection'] },
    ignore
  );
  chrome.contextMenus.create(
    { id: MENU_SEL_SKIP, title: '选中的段落不翻译', contexts: ['selection'] },
    ignore
  );
  if (details.reason === 'install') {
    chrome.runtime.openOptionsPage();
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab || tab.id == null) return;
  if (info.menuItemId === MENU_ID) {
    toggleTab(tab.id);
    return;
  }
  const type =
    info.menuItemId === MENU_SEL_TRANSLATE ? 'bt:selTranslate' :
    info.menuItemId === MENU_SEL_SKIP ? 'bt:selSkip' : null;
  if (!type || !(await ensureContent(tab.id))) return;
  // 发给选区所在的框架（iframe 里选中的文字也能处理）
  chrome.tabs.sendMessage(tab.id, { type }, { frameId: info.frameId || 0 }).catch((e) => {
    console.warn('[对照翻译]', e.message);
  });
});

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'toggle-translate') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id != null) toggleTab(tab.id);
});

/** 只和顶层框架对话：顶层负责界面、汇总进度，再把指令转发给各个 iframe */
const TOP = { frameId: 0 };

/** content script 可能未注入（扩展刚安装/刷新），需要时补注入 */
async function ensureContent(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: 'bt:ping' }, TOP);
    if (pong && pong.ok) return true;
  } catch {
    /* 未注入 */
  }
  try {
    const target = { tabId, allFrames: true };
    await chrome.scripting.insertCSS({ target, files: ['src/content.css'] });
    await chrome.scripting.executeScript({ target, files: ['src/content.js'] });
    return true;
  } catch (e) {
    // 个别 iframe 不允许注入时，只给顶层注入也能用
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: ['src/content.css'] });
      await chrome.scripting.executeScript({ target: { tabId }, files: ['src/content.js'] });
      return true;
    } catch {
      console.warn('[对照翻译] 无法注入脚本：', e.message);
      return false;
    }
  }
}

async function toggleTab(tabId) {
  if (!(await ensureContent(tabId))) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'bt:toggle' }, TOP);
  } catch (e) {
    console.warn('[对照翻译]', e.message);
  }
}

/** 处理一次批量翻译：先查缓存，未命中的才请求模型 */
async function handleTranslate(payload) {
  const settings = await getSettings();
  const merged = {
    ...settings,
    sourceLang: payload.sourceLang || settings.sourceLang,
    targetLang: payload.targetLang || settings.targetLang,
  };
  if (!merged.endpoint) throw new Error('尚未配置服务端地址，请先打开设置页完成配置');
  if (!merged.apiKey && merged.apiStyle !== 'openai') throw new Error('尚未配置 API Key，请先打开设置页完成配置');
  if (!merged.model) throw new Error('尚未配置模型名称，请先打开设置页完成配置');

  const items = payload.items || [];
  const result = new Array(items.length).fill(null);

  const keys = items.map((text) =>
    cacheKey({ text, model: merged.model, sourceLang: merged.sourceLang, targetLang: merged.targetLang })
  );
  if (merged.useCache) {
    const cached = await cacheGetMany([...new Set(keys)]);
    keys.forEach((k, i) => {
      if (typeof cached[k] === 'string') result[i] = cached[k];
    });
  }

  const missIdx = result.map((v, i) => (v === null ? i : -1)).filter((i) => i >= 0);
  if (missIdx.length) {
    const out = await translateBatch(merged, missIdx.map((i) => items[i]));
    const toCache = {};
    missIdx.forEach((origIdx, k) => {
      result[origIdx] = out[k];
      if (merged.useCache && out[k]) toCache[keys[origIdx]] = out[k];
    });
    if (Object.keys(toCache).length) {
      cacheSetMany(toCache).catch(() => {});
    }
  }
  return { translations: result, fromCache: items.length - missIdx.length };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg && msg.type) {
        case 'bt:init': {
          const s = await getSettings();
          const { apiKey, ...safe } = s;
          sendResponse({
            ok: true,
            settings: { ...safe, hasApiKey: Boolean(apiKey) },
            languages: LANGUAGES,
            targetLanguages: TARGET_LANGUAGES,
          });
          break;
        }
        case 'bt:translate': {
          const data = await handleTranslate(msg);
          sendResponse({ ok: true, ...data });
          break;
        }
        case 'bt:test': {
          const s = await getSettings();
          const data = await testConnection({ ...DEFAULT_SETTINGS, ...s, ...(msg.settings || {}) });
          sendResponse({ ok: true, ...data });
          break;
        }
        case 'bt:saveSettings': {
          await saveSettings(msg.patch || {});
          sendResponse({ ok: true });
          break;
        }
        case 'bt:cacheStats': {
          sendResponse({ ok: true, ...(await cacheStats()) });
          break;
        }
        case 'bt:cacheClear': {
          sendResponse({ ok: true, removed: await cacheClear() });
          break;
        }
        case 'bt:openOptions': {
          chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          break;
        }
        case 'bt:tabAction': {
          const tabId = msg.tabId;
          if (!(await ensureContent(tabId))) throw new Error('当前页面不允许注入脚本（如 Chrome 商店、设置页）');
          const res = await chrome.tabs.sendMessage(tabId, { type: msg.action, payload: msg.payload }, TOP);
          sendResponse({ ok: true, result: res });
          break;
        }
        // 顶层框架 → 所有框架（iframe 里的脚本处理 bt:frame* 指令，顶层自己忽略）
        case 'bt:broadcast': {
          const tabId = sender.tab && sender.tab.id;
          if (tabId == null || sender.frameId !== 0) throw new Error('只有顶层框架可以广播');
          chrome.tabs.sendMessage(tabId, msg.message).catch(() => {});
          sendResponse({ ok: true });
          break;
        }
        // iframe → 顶层：进度上报、加入正在进行的翻译
        case 'bt:frameProgress':
        case 'bt:frameJoin': {
          const tabId = sender.tab && sender.tab.id;
          if (tabId == null || !sender.frameId) throw new Error('只接受 iframe 发来的消息');
          const res = await chrome.tabs
            .sendMessage(tabId, { ...msg, frameId: sender.frameId }, TOP)
            .catch(() => null);
          sendResponse({ ok: true, result: res });
          break;
        }
        default:
          sendResponse({ ok: false, error: '未知消息类型: ' + (msg && msg.type) });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e && e.message ? e.message : String(e) });
    }
  })();
  return true; // 异步响应
});
