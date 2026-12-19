const api = globalThis.browser ?? globalThis.chrome;
const status = document.getElementById('status');
const grant = document.getElementById('grant');
const perm = { origins: ['<all_urls>'] };

async function refresh() {
  const ok = await api.permissions.contains(perm);
  status.className = ok ? 'ok' : 'warn';
  status.textContent = ok
    ? `已启用（v${api.runtime.getManifest().version}）。打开下载器网页即可下载跨域视频。`
    : '还没有获得访问视频网站的权限，请点击下方按钮授权。';
  grant.classList.toggle('hidden', ok);
}

grant.addEventListener('click', async () => {
  try {
    await api.permissions.request(perm);
  } catch {}
  refresh();
});

const links = document.getElementById('links');
for (const host of SITE_HOSTS.filter((h) => !['localhost', '127.0.0.1'].includes(h))) {
  const a = document.createElement('a');
  a.className = 'btn secondary';
  a.href = `https://${host}/`;
  a.target = '_blank';
  a.textContent = `打开下载器 ${host}`;
  links.appendChild(a);
}

refresh();
