# M3U8 视频下载器（纯浏览器版）

一个纯静态网页，所有工作都在访问者自己的浏览器里完成：解析 M3U8、多连接并发下载、AES-128 解密，并按顺序写入本地磁盘。不需要后端服务器，可以直接部署到 GitHub Pages。

配套的 **“M3U8 下载助手”扩展**（Chrome / Edge / Firefox / Safari）负责解除跨域限制：装上后，不允许跨域的视频网站也能在网页里下载。界面始终是这个网页，扩展本身没有界面。

```
网页（GitHub Pages）── fetch ──▶ 视频 CDN
   ▲                               │ 响应里没有跨域许可头
   │ 扩展用 declarativeNetRequest 补上 Access-Control-Allow-Origin
   └──────── 浏览器放行，网页拿到数据 ◀──┘
```

扩展只修改响应头，不中转数据，所以下载速度和网页直接下载一样。规则只对“由下载器网站发起的请求”生效，其他网站不能借用它绕过跨域。

## 功能

- **M3U8 解析**：支持主播放列表（多码率选择、单独音轨）和媒体播放列表，识别 `EXT-X-KEY`、`EXT-X-MAP`、`EXT-X-BYTERANGE`、`EXT-X-DISCONTINUITY`
- **按时间段截取**：只下载与所选时间段有重叠的切片
- **并发下载**：1–32 个并发连接
- **滑动窗口与按序写盘**：切片乱序完成时先放进缓存，再按顺序写出；窗口大小为并发数 × 2，内存占用基本恒定
- **重试与校验**：比对 `Content-Length` 判断数据是否截断；失败时按指数退避重试；403/404 等永久错误会尽早放弃
- **AES-128 解密**：使用 WebCrypto，支持显式 IV 和按媒体序号推导的 IV
- **伪装切片修复**：自动去掉 TS 切片前面伪装的图片文件头
- **三种保存方式**

  | 方式 | 浏览器 | 磁盘占用 | 断点续传 |
  |---|---|---|---|
  | 直接写入磁盘（File System Access API） | Chrome / Edge | 1 倍 | 暂停后可以继续；崩溃或直接关闭页面会丢失进度 |
  | 浏览器存储（OPFS） | Chrome / Edge / Firefox / Safari | 导出时临时占 2 倍 | 刷新或崩溃后都能继续 |
  | 内存 | 所有浏览器 | 只占内存 | 不支持 |

- **输出格式**：TS 直接拼接；也可以用 [mux.js](https://github.com/videojs/mux.js) 逐片转成 MP4（fMP4），内存占用不会随文件变大而增加。fMP4 源直接拼接输出 MP4。

## 限制

- **跨域（CORS）**：没装下载助手时，视频服务器必须返回 `Access-Control-Allow-Origin` 响应头，网页才能读取数据。装上下载助手后没有这个限制，也可以在“高级”里自定义 `Referer`。
- **不支持**：SAMPLE-AES 加密、DRM（Widevine/FairPlay）保护的视频。
- **音视频分离**：如果码流的音频是单独的轨道，需要分别下载视频和音轨。
- **连接数**：HTTP/1.1 下浏览器对同一域名最多约 6 个连接，HTTP/2 不受此限。

请只下载你有权保存的内容。

## 本地运行

页面使用 ES Module，必须通过 HTTP 访问，不能直接双击打开 `index.html`：

```bash
python3 -m http.server 8000
```

然后打开 <http://localhost:8000>。`localhost` 属于安全上下文，所有功能都能用。

也可以通过 `?url=` 参数预先填入地址：`https://你的域名/?url=https://example.com/index.m3u8`

## 部署到 GitHub Pages

```bash
git init
git add .
git commit -m "M3U8 downloader"
git branch -M main
git remote add origin https://github.com/<用户名>/<仓库名>.git
git push -u origin main
```

然后在仓库的 **Settings → Pages** 中，Source 选择 “Deploy from a branch”，分支选 `main`，目录选 `/ (root)`，保存。1–2 分钟后访问 `https://<用户名>.github.io/<仓库名>/` 即可。

### 绑定自己的域名

1. 在域名注册商的 DNS 控制台添加解析记录：
   - 子域名（如 `dl.example.com`）：添加一条 `CNAME` 记录，主机记录填 `dl`，记录值填 `<用户名>.github.io`
   - 根域名（`example.com`）：添加 4 条 `A` 记录，主机记录填 `@`，记录值分别为 `185.199.108.153`、`185.199.109.153`、`185.199.110.153`、`185.199.111.153`
2. 在 **Settings → Pages → Custom domain** 中填入你的域名并保存
3. DNS 生效后勾选 **Enforce HTTPS**。页面必须通过 HTTPS 访问，直接写盘、OPFS 和 WebCrypto 才能使用。

## 下载助手扩展

构建、本地调试和上架各浏览器商店的步骤见 [extension/PUBLISH.md](extension/PUBLISH.md)。简单来说：

1. 在 `extension/config.json` 里填上你的网站域名
2. 运行 `python3 tools/build_extension.py --release`，生成各浏览器的 zip
3. 提交到 Edge / Chrome / Firefox 商店；Safari 需要在 Mac 上转换
4. 把商店链接填进 `js/config.js`，网页就会显示“一键安装”按钮

## 目录结构

```
index.html          页面
css/style.css       样式
js/app.js           界面与任务管理
js/m3u8.js          M3U8 解析、时间段筛选
js/engine.js        并发下载、滑动窗口、按序写盘、重试、解密
js/writers.js       三种保存方式
js/opfs-worker.js   OPFS 同步写入 Worker
js/transmux.js      TS → MP4 转封装（调用 mux.js）
js/store.js         IndexedDB 保存任务进度
js/helper.js        与下载助手扩展通信
js/config.js        各浏览器商店的扩展安装链接
privacy.html        隐私政策（商店审核需要）
vendor/mux.min.js   mux.js 6.3.0（Apache-2.0）
extension/          下载助手扩展源码与配置
tools/build_extension.py  构建各浏览器的扩展安装包
```
