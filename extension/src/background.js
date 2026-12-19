// M3U8 下载助手 - 后台脚本
// 跨域放行由静态规则 rules.json 完成（只对 SITE_HOSTS 发起的请求生效）。
// 这里只处理网页请求的“自定义 Referer / Origin”，用会话规则实现，浏览器关闭后自动失效。
importScriptsSafe();

const api = globalThis.browser ?? globalThis.chrome;
const VERSION = api.runtime.getManifest().version;
const REFERER_RULE_BASE = 1000; // 1000 起为动态 Referer 规则
const MAX_REFERER_RULES = 50;

function importScriptsSafe() {
  // Chrome/Edge 的 service worker 中由构建脚本注入 site-hosts.js；Firefox/Safari 通过 manifest 的 scripts 加载
  if (typeof SITE_HOSTS === 'undefined' && typeof importScripts === 'function') importScripts('site-hosts.js');
}

function isAllowedSender(sender) {
  try {
    const host = new URL(sender.url || sender.origin).hostname;
    return SITE_HOSTS.includes(host);
  } catch {
    return false;
  }
}

async function hasHostPermission() {
  try {
    return await api.permissions.contains({ origins: ['<all_urls>'] });
  } catch {
    return true;
  }
}

function isValidHost(h) {
  return typeof h === 'string' && /^[a-z0-9.-]{1,253}$/i.test(h);
}

async function setReferer({ hosts, referer, origin }) {
  if (!Array.isArray(hosts) || !hosts.length || hosts.length > 20 || !hosts.every(isValidHost)) {
    throw new Error('hosts 无效');
  }
  const headers = [];
  if (referer) {
    const u = new URL(referer); // 校验格式
    if (!/^https?:$/.test(u.protocol)) throw new Error('referer 必须是 http(s) 地址');
    headers.push({ header: 'referer', operation: 'set', value: u.href });
  }
  if (origin) {
    const u = new URL(origin);
    if (!/^https?:$/.test(u.protocol)) throw new Error('origin 必须是 http(s) 地址');
    headers.push({ header: 'origin', operation: 'set', value: u.origin });
  }

  const existing = await api.declarativeNetRequest.getSessionRules();
  const sameHosts = existing.filter((r) =>
    r.id >= REFERER_RULE_BASE && JSON.stringify(r.condition.requestDomains) === JSON.stringify(hosts));
  const removeRuleIds = sameHosts.map((r) => r.id);
  const addRules = [];
  if (headers.length) {
    const used = new Set(existing.map((r) => r.id));
    let id = REFERER_RULE_BASE;
    while (used.has(id) && !removeRuleIds.includes(id)) id++;
    if (id >= REFERER_RULE_BASE + MAX_REFERER_RULES) {
      // 规则太多时清空旧的
      removeRuleIds.push(...existing.filter((r) => r.id >= REFERER_RULE_BASE).map((r) => r.id));
      id = REFERER_RULE_BASE;
    }
    addRules.push({
      id,
      priority: 2,
      action: { type: 'modifyHeaders', requestHeaders: headers },
      condition: {
        requestDomains: hosts,
        initiatorDomains: SITE_HOSTS,
        resourceTypes: ['xmlhttprequest'],
      },
    });
  }
  await api.declarativeNetRequest.updateSessionRules({ removeRuleIds: [...new Set(removeRuleIds)], addRules });
  return { rules: addRules.length };
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!isAllowedSender(sender)) return false;
  (async () => {
    switch (msg?.type) {
      case 'ping':
        return { version: VERSION, hostPermission: await hasHostPermission() };
      case 'setReferer':
        return setReferer(msg);
      case 'clearReferer': {
        const rules = await api.declarativeNetRequest.getSessionRules();
        await api.declarativeNetRequest.updateSessionRules({
          removeRuleIds: rules.filter((r) => r.id >= REFERER_RULE_BASE).map((r) => r.id),
        });
        return {};
      }
      default:
        throw new Error('未知请求');
    }
  })().then(
    (result) => sendResponse({ ok: true, result }),
    (err) => sendResponse({ ok: false, error: String(err?.message || err) }),
  );
  return true; // 异步响应
});
