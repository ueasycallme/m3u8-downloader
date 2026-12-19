// M3U8 下载助手 - 内容脚本，只注入到下载器网站
// 作用：告诉网页“助手已安装”，并把网页的请求转交给后台脚本
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const VERSION = api.runtime.getManifest().version;

  document.documentElement.dataset.m3u8Helper = VERSION;

  const reply = (id, payload) =>
    window.postMessage({ source: 'm3u8-helper', id, ...payload }, location.origin);

  window.addEventListener('message', (e) => {
    if (e.source !== window || e.origin !== location.origin) return;
    const msg = e.data;
    if (!msg || msg.target !== 'm3u8-helper') return;
    const { id, ...rest } = msg;
    delete rest.target;
    let p;
    try {
      p = api.runtime.sendMessage(rest);
    } catch {
      p = Promise.reject(new Error());
    }
    p.then(
      (res) => reply(id, res || { ok: false, error: '无响应' }),
      // 扩展被更新或停用后，旧页面里的内容脚本会失效
      (err) => reply(id, { ok: false, error: err?.message || '下载助手已更新或停用，请刷新页面' }),
    );
  });

  window.postMessage({ source: 'm3u8-helper', type: 'ready', version: VERSION }, location.origin);
})();
