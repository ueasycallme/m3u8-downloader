// 与“M3U8 下载助手”扩展通信
// 扩展的内容脚本会在 <html> 上写入 data-m3u8-helper="版本号"，并通过 postMessage 转发请求

let seq = 0;
const pending = new Map();
const readyListeners = [];

window.addEventListener('message', (e) => {
  if (e.source !== window || e.origin !== location.origin) return;
  const msg = e.data;
  if (!msg || msg.source !== 'm3u8-helper') return;
  if (msg.type === 'ready') {
    readyListeners.forEach((fn) => fn(msg.version));
    return;
  }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error || '下载助手出错'));
});

export function helperVersion() {
  return document.documentElement.dataset.m3u8Helper || null;
}

export function onHelperReady(fn) {
  readyListeners.push(fn);
}

function call(type, data = {}, timeout = 5000) {
  if (!helperVersion()) return Promise.reject(new Error('未安装下载助手'));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    window.postMessage({ target: 'm3u8-helper', id, type, ...data }, location.origin);
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error('下载助手无响应，请刷新页面'));
    }, timeout);
  });
}

/** @returns {Promise<{version:string, hostPermission:boolean}>} */
export const ping = () => call('ping');

/** 让发往 hosts 的请求带上指定的 Referer / Origin（浏览器关闭后失效） */
export const setReferer = (hosts, referer, origin) => call('setReferer', { hosts, referer, origin });

export const clearReferer = () => call('clearReferer');

export function detectBrowser() {
  const ua = navigator.userAgent;
  if (/Edg\//.test(ua)) return 'edge';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Safari\//.test(ua) && !/Chrome\/|Chromium\//.test(ua)) return 'safari';
  return 'chrome';
}

export const BROWSER_NAMES = { edge: 'Microsoft Edge', chrome: 'Google Chrome', firefox: 'Firefox', safari: 'Safari' };
