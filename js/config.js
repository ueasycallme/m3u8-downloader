// 下载助手扩展在各浏览器商店的安装地址。上架后把链接填进来，页面就会显示“一键安装”按钮。
// 留空的浏览器会显示“即将上架”，并提供手动安装包（见 README）。
export const STORE_LINKS = {
  edge: '',    // https://microsoftedge.microsoft.com/addons/detail/<扩展ID>
  chrome: '',  // https://chromewebstore.google.com/detail/<扩展ID>
  firefox: '', // https://addons.mozilla.org/zh-CN/firefox/addon/<扩展名>/
  safari: '',  // https://apps.apple.com/app/<App ID>
};

// 商店还没上架时，可以提供手动安装包的下载地址（如 GitHub Releases 页面）
export const MANUAL_INSTALL_URL = '';
