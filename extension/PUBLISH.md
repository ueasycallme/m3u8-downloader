# 下载助手扩展：构建与上架说明

## 1. 填写你的网站域名

编辑 [config.json](config.json)，把 `site_hosts` 改成下载器网页实际使用的域名（只写域名，不要带 `https://` 和路径）：

```json
"site_hosts": ["dl.你的域名.com", "你的GitHub用户名.github.io"],
"gecko_id": "m3u8-helper@你的域名.com"
```

- 扩展**只在这些网站上生效**，其他网站无法借用它绕过跨域限制。
- `gecko_id` 是 Firefox 扩展的唯一 ID，第一次上架后就不能再改。
- 以后换域名，需要改这里并重新提交扩展。

## 2. 构建

```bash
python3 tools/build_extension.py --release
```

`--release` 会去掉 `localhost`、`127.0.0.1` 这类开发地址。生成的文件：

| 文件 | 用途 |
|---|---|
| `dist/m3u8-helper-chrome-<版本>.zip` | 提交到 Edge 加载项商店和 Chrome 网上应用店 |
| `dist/m3u8-helper-firefox-<版本>.zip` | 提交到 Firefox 附加组件商店（AMO） |
| `dist/extension-safari/` | 在 Mac 上转换成 Safari 扩展 |

本地调试时不加 `--release`，然后在 `chrome://extensions` 或 `edge://extensions` 中开启"开发者模式"，点"加载已解压的扩展程序"，选择 `dist/extension-chrome`。Firefox 的调试方法：打开 `about:debugging`，选"此 Firefox"，点"临时载入附加组件"，再选择 `dist/extension-firefox/manifest.json`。

## 3. 上架

审核时最常被问到的是"访问所有网站"权限。可以用下面这段说明（Chrome、Edge 的权限说明栏，以及 AMO 的审核备注都适用）：

> 本扩展是“M3U8 视频下载器”网页（https://你的域名/）的配套组件，单一用途：允许该网页读取视频服务器上的 HLS 播放列表和视频切片。视频可能存放在任意域名的 CDN 上，因此需要 host 权限。扩展只通过 declarativeNetRequest 为“由下载器网页发起”的请求添加 CORS 响应头（规则限定了 initiatorDomains），对其他网页不起作用，不读取网页内容，不收集任何数据，也不包含远程代码。

隐私政策地址填 `https://你的域名/privacy.html`（项目已经带了这个页面）。

### Microsoft Edge 加载项（免费，国内可访问，建议优先上架）
1. 用微软账号注册 [Partner Center](https://partner.microsoft.com/dashboard/microsoftedge/overview) 开发者账号（免费）
2. 创建新扩展，上传 `m3u8-helper-chrome-<版本>.zip`
3. 填写说明、截图（至少 1 张，1280×800 或 640×400）、隐私政策地址、权限说明
4. 提交审核，一般需要几个工作日

### Chrome 网上应用店（一次性收费 5 美元，国内访问需要翻墙）
1. 在 [Chrome Web Store 开发者控制台](https://chrome.google.com/webstore/devconsole) 注册账号，支付注册费
2. 上传同一个 `m3u8-helper-chrome-<版本>.zip`
3. 在"隐私权"标签页中，单一用途、权限理由、数据使用情况都要填写（勾选"不收集用户数据"）
4. 提交审核

### Firefox 附加组件 AMO（免费）
1. 用 Firefox 账号登录 [AMO 开发者中心](https://addons.mozilla.org/developers/)
2. 提交新附加组件，选择"在本站上架"，上传 `m3u8-helper-firefox-<版本>.zip`
3. 扩展代码没有压缩或混淆，不需要另外提交源码
4. 通过自动审核后即可上架，之后可能还会有人工复审

### Safari（需要 Mac 和 Apple 开发者账号，年费 99 美元）
1. 在 Mac 上安装 Xcode，然后运行：
   ```bash
   xcrun safari-web-extension-converter dist/extension-safari --app-name "M3U8 下载助手"
   ```
2. 用 Xcode 打开生成的项目，签名后上传到 App Store Connect，通过 Mac App Store（以及 iOS App Store，如果需要）分发
3. **注意**：
   - Safari 的扩展安装后默认是关闭的。用户需要到"Safari 设置 → 扩展"里勾选启用，还要允许它访问网站，所以做不到真正的一键安装。
   - 本扩展依赖 `declarativeNetRequest` 修改**响应头**。Safari 对这项功能的支持比 Chrome 和 Firefox 晚，也更不完整，**必须先在 Mac 上实测**，再决定是否上架。

## 4. 上架后

把商店链接填进网页的 [js/config.js](../js/config.js)，推送到 GitHub。之后访问者遇到跨域限制时，页面会根据他用的浏览器显示"一键安装"按钮。

## 5. 更新扩展

修改 `config.json` 里的 `version`（比如 `1.0.1`），重新构建，再把新的 zip 上传到各个商店。网页部分的更新不需要重新提交扩展。
