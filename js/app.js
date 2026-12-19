import { parsePlaylist, selectRange } from './m3u8.js';
import { Downloader, fetchBytes } from './engine.js';
import { DirectWriter, OpfsWriter, MemoryWriter, supports, listOpfsFiles, deleteOpfsFile, getOpfsFile, triggerDownload } from './writers.js';
import { TsToMp4, loadMuxJs } from './transmux.js';
import { jobs } from './store.js';
import * as helper from './helper.js';
import { STORE_LINKS, MANUAL_INSTALL_URL } from './config.js';

const $ = (id) => document.getElementById(id);
const el = {
  form: $('parseForm'), url: $('url'), parseBtn: $('parseBtn'),
  variantRow: $('variantRow'), variant: $('variant'), info: $('info'),
  optCard: $('optCard'), tStart: $('tStart'), tEnd: $('tEnd'), concurrency: $('concurrency'),
  retries: $('retries'), format: $('format'), mode: $('mode'), filename: $('filename'),
  rangeInfo: $('rangeInfo'), modeHint: $('modeHint'), startBtn: $('startBtn'),
  progCard: $('progCard'), bar: $('bar'), stats: $('stats'),
  pauseBtn: $('pauseBtn'), resumeBtn: $('resumeBtn'), cancelBtn: $('cancelBtn'),
  jobsCard: $('jobsCard'), jobs: $('jobs'), storageInfo: $('storageInfo'), log: $('log'),
  helperBar: $('helperBar'), helperStatus: $('helperStatus'), helperInstallToggle: $('helperInstallToggle'),
  installCard: $('installCard'), installReason: $('installReason'), installButtons: $('installButtons'),
  referer: $('referer'), refererToggle: $('refererToggle'), refererRow: $('refererRow'),
  parseMsg: $('parseMsg'), progMsg: $('progMsg'), progTitle: $('progTitle'), progPct: $('progPct'),
  saveSummary: $('saveSummary'), moreOpts: $('moreOpts'), logCount: $('logCount'), logBox: $('logBox'),
};

/** 在相关控件旁边显示一条反馈（同时记入日志） */
function notify(box, text, level = 'info') {
  log(text, level);
  box.className = `msg ${level}`;
  box.textContent = text;
}
function clearMsg(box) {
  box.className = 'msg hidden';
  box.textContent = '';
}

const state = {
  master: null,
  mediaUrl: '',
  playlist: null,
  current: null, // { job, writer, dl }
};

// ---------- 工具函数 ----------
function log(msg, level = 'info') {
  const line = document.createElement('div');
  if (level !== 'info') line.className = level;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  el.log.appendChild(line);
  while (el.log.childNodes.length > 500) el.log.firstChild.remove();
  el.log.scrollTop = el.log.scrollHeight;
  if (el.logCount) el.logCount.textContent = `（${el.log.childNodes.length} 条）`;
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + u[i];
}

function fmtTime(sec) {
  if (!isFinite(sec)) return '--';
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(s).padStart(2, '0')}`;
}

function parseTime(str) {
  str = String(str).trim();
  if (!str) return NaN;
  const parts = str.split(':').map(Number);
  if (parts.some((p) => isNaN(p) || p < 0)) return NaN;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

async function sha1Hex(text) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

function sanitize(name) {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim().slice(0, 150) || 'video';
}

function guessName(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean).map(decodeURIComponent);
    let name = (parts.pop() || 'video').replace(/\.m3u8$/i, '');
    if (/^(index|playlist|master|prog_index|chunklist.*|media.*|\d+k?)$/i.test(name) && parts.length) name = parts.pop();
    return sanitize(name);
  } catch {
    return 'video';
  }
}

function isNetworkError(err) {
  return err instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(err?.message || '');
}

function explainFetchError(err) {
  if (!isNetworkError(err)) return err.message;
  if (!helper.helperVersion()) {
    showInstall('这个视频网站不允许其他网页读取它的视频（浏览器的跨域限制）。装上下载助手后，就能在本页面直接下载。');
    return '无法读取这个链接：视频网站不允许其他网页直接访问。';
  }
  if (state.helperNoPermission) {
    return '下载助手还没有获得访问视频网站的权限：请点击浏览器工具栏中的“M3U8 下载助手”图标授权，然后重试。';
  }
  return '无法读取这个链接：可能是网络不通、链接已过期，或网站需要特定的 Referer（可点击下方“自定义 Referer”填写视频所在网页的地址）。';
}

// ---------- 下载助手 ----------
function showInstall(reason) {
  const current = helper.detectBrowser();
  el.installReason.textContent = reason || '下载助手可以让本页面下载不允许跨域访问的视频网站。';
  el.installButtons.innerHTML = '';

  const link = STORE_LINKS[current];
  if (link) {
    const a = document.createElement('a');
    a.className = 'button primary';
    a.href = link;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = `安装到 ${helper.BROWSER_NAMES[current]}`;
    el.installButtons.appendChild(a);
  } else {
    const span = document.createElement('span');
    span.className = 'button';
    span.textContent = `${helper.BROWSER_NAMES[current]} 版即将上架`;
    el.installButtons.appendChild(span);
  }

  // 其他浏览器：一行小字链接，不和主按钮抢注意力
  const others = Object.keys(STORE_LINKS).filter((b) => b !== current);
  const line = document.createElement('span');
  line.className = 'muted small';
  line.append('其他浏览器：');
  others.forEach((b, i) => {
    if (i) line.append(' · ');
    if (STORE_LINKS[b]) {
      const a = document.createElement('a');
      a.href = STORE_LINKS[b];
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = helper.BROWSER_NAMES[b];
      line.append(a);
    } else {
      line.append(`${helper.BROWSER_NAMES[b]}（即将上架）`);
    }
  });
  if (MANUAL_INSTALL_URL) {
    const a = document.createElement('a');
    a.href = MANUAL_INSTALL_URL;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = '手动安装包';
    line.append(' · ', a);
  }
  el.installButtons.appendChild(line);

  el.installCard.classList.remove('hidden');
  el.helperInstallToggle.classList.add('hidden');
}

async function refreshHelper() {
  const v = helper.helperVersion();
  if (!v) {
    el.helperBar.className = 'helper off';
    el.helperStatus.textContent = '未安装下载助手（部分网站的视频需要它）';
    el.helperInstallToggle.classList.remove('hidden');
    return;
  }
  el.installCard.classList.add('hidden');
  el.helperInstallToggle.classList.add('hidden');
  try {
    const info = await helper.ping();
    state.helperNoPermission = !info.hostPermission;
    if (info.hostPermission) {
      el.helperBar.className = 'helper on';
      el.helperBar.title = `版本 ${info.version}`;
      el.helperStatus.textContent = '下载助手已启用';
    } else {
      el.helperBar.className = 'helper warn-state';
      el.helperStatus.textContent = '下载助手未授权：点浏览器工具栏中的助手图标授权后刷新本页';
    }
  } catch (err) {
    el.helperBar.className = 'helper warn-state';
    el.helperStatus.textContent = `下载助手无响应：${err.message}`;
  }
}

el.helperInstallToggle.addEventListener('click', () => {
  if (el.installCard.classList.contains('hidden')) showInstall('');
  else el.installCard.classList.add('hidden');
});
helper.onHelperReady(() => refreshHelper());

el.refererToggle.addEventListener('click', () => {
  const show = el.refererRow.classList.toggle('hidden') === false;
  if (show) el.referer.focus();
});

/** 让发往这些地址所在域名的请求带上 Referer（需要下载助手） */
async function applyReferer(referer, urls) {
  if (!referer) return;
  if (!helper.helperVersion()) {
    showInstall('自定义 Referer 需要安装下载助手（浏览器不允许网页自己修改 Referer）。');
    throw new Error('自定义 Referer 需要安装下载助手');
  }
  const hosts = [...new Set(urls.map((u) => new URL(u).hostname))];
  for (let i = 0; i < hosts.length; i += 20) {
    await helper.setReferer(hosts.slice(i, i + 20), referer, new URL(referer).origin);
  }
}

function playlistUrls(pl) {
  const urls = new Set();
  for (const s of pl.segments) {
    urls.add(s.url);
    if (s.key?.uri) urls.add(s.key.uri);
    if (s.map?.url) urls.add(s.map.url);
  }
  return [...urls];
}

async function fetchText(url) {
  const buf = await fetchBytes(url, { retries: 2, timeout: 20000 });
  return new TextDecoder().decode(buf);
}

// ---------- 解析 ----------
el.form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = el.url.value.trim();
  el.parseBtn.disabled = true;
  el.parseBtn.textContent = '解析中…';
  el.logBox.open = true; // 解析后展开运行日志，方便查看过程
  clearMsg(el.parseMsg);
  el.installCard.classList.add('hidden');
  el.helperInstallToggle.classList.toggle('hidden', !!helper.helperVersion());
  el.optCard.classList.add('hidden');
  el.variantRow.classList.add('hidden');
  try {
    log(`解析 ${url}`);
    await applyReferer(el.referer.value.trim(), [url]);
    const pl = parsePlaylist(await fetchText(url), url);
    if (pl.type === 'master') {
      state.master = pl;
      el.variant.innerHTML = '';
      pl.variants.forEach((v, i) => {
        const o = new Option(
          [v.resolution, v.bandwidth ? `${Math.round(v.bandwidth / 1000)} kbps` : '', v.codecs].filter(Boolean).join(' · ') || `码流 ${i + 1}`,
          v.url,
        );
        el.variant.add(o);
      });
      pl.media.filter((m) => m.type === 'AUDIO').forEach((m) => {
        el.variant.add(new Option(`仅音轨：${m.name}${m.language ? ` (${m.language})` : ''}`, m.url));
      });
      el.variantRow.classList.remove('hidden');
      log(`主播放列表：${pl.variants.length} 个码流，已默认选择最高码率`);
      await loadMedia(el.variant.value);
    } else {
      state.master = null;
      await loadMedia(url, pl);
    }
    el.filename.value = guessName(url);
  } catch (err) {
    const text = explainFetchError(err);
    // 安装引导已经说明了原因，就不再重复显示错误
    if (el.installCard.classList.contains('hidden')) notify(el.parseMsg, text, 'error');
    else log(text, 'error');
  } finally {
    el.parseBtn.disabled = !!state.current;
    el.parseBtn.textContent = '解析';
  }
});

el.url.addEventListener('input', () => el.parseBtn.classList.add('primary'));

el.variant.addEventListener('change', () => {
  clearMsg(el.parseMsg);
  loadMedia(el.variant.value).catch((err) => notify(el.parseMsg, explainFetchError(err), 'error'));
});

async function loadMedia(url, parsed) {
  const referer = el.referer.value.trim();
  if (!parsed) await applyReferer(referer, [url]);
  const pl = parsed || parsePlaylist(await fetchText(url), url);
  if (pl.type !== 'media') throw new Error('嵌套的主播放列表暂不支持');
  if (!pl.segments.length) throw new Error('播放列表中没有切片');
  await applyReferer(referer, playlistUrls(pl));
  state.referer = referer;
  state.mediaUrl = url;
  state.playlist = pl;

  const warnings = [];
  if (!pl.endList) warnings.push('这是直播流（无 #EXT-X-ENDLIST），只会下载当前列表中已有的切片。');
  if (pl.encryptionMethods.some((m) => m !== 'AES-128')) warnings.push(`使用了 ${pl.encryptionMethods.join('/')} 加密，浏览器无法解密，无法下载。`);
  const variant = state.master?.variants.find((v) => v.url === url);
  if (variant?.audioGroup && state.master.media.some((m) => m.type === 'AUDIO' && m.groupId === variant.audioGroup)) {
    warnings.push('该码流的音频是单独的轨道，这里只会下载视频画面；音轨可在上方下拉框中单独选择下载。');
  }

  if (pl.hasDiscontinuity) warnings.push('视频中途有编码参数变化（EXT-X-DISCONTINUITY），转成 MP4 时个别播放器可能出现跳帧。');
  const facts = [
    `时长 <b>${fmtTime(pl.totalDuration)}</b>`,
    `${pl.segments.length} 个切片`,
    pl.isFmp4 ? 'fMP4' : 'MPEG-TS',
    pl.encrypted ? `${pl.encryptionMethods.join('/')} 加密` : '未加密',
  ];
  el.info.innerHTML = `<div class="summary">${facts.join('<span class="muted"> · </span>')}</div>`
    + (warnings.length ? `<ul class="warn small">${warnings.map((w) => `<li>${w}</li>`).join('')}</ul>` : '');

  el.tStart.value = '0:00';
  el.tEnd.value = fmtTime(Math.ceil(pl.totalDuration));
  el.format.disabled = pl.isFmp4;
  if (pl.isFmp4) el.format.value = 'mp4';
  el.optCard.classList.remove('hidden');
  // 下一步是“开始下载”：解析按钮退为次要样式，避免两个同样醒目的按钮
  el.parseBtn.classList.remove('primary');
  updateRangeInfo();
  updateModeHint();
  log(`媒体列表：${pl.segments.length} 个切片，时长 ${fmtTime(pl.totalDuration)}`);
}

function currentRange() {
  const pl = state.playlist;
  const ts = parseTime(el.tStart.value);
  const te = parseTime(el.tEnd.value);
  if (isNaN(ts) || isNaN(te) || te <= ts) return null;
  return selectRange(pl.segments, ts, te);
}

function updateRangeInfo() {
  if (!state.playlist) return;
  const r = currentRange();
  el.startBtn.disabled = !r || !!state.current;
  if (!r) {
    el.rangeInfo.innerHTML = '<span class="error">时间格式不对，可以写成 90、1:30 或 1:02:03，且结束要晚于开始</span>';
    return;
  }
  const segs = state.playlist.segments;
  const full = r.from === 0 && r.to === segs.length;
  el.rangeInfo.textContent = full
    ? `下载完整视频，共 ${segs.length} 个切片`
    : `实际下载 ${fmtTime(segs[r.from].start)} – ${fmtTime(segs[r.to - 1].end)}（${r.to - r.from} 个切片，按切片边界对齐）`;
}
el.tStart.addEventListener('input', updateRangeInfo);
el.tEnd.addEventListener('input', updateRangeInfo);

function updateModeHint() {
  const m = el.mode.value;
  const hints = {
    direct: supports.direct ? '会弹出“另存为”对话框，边下边写入你选择的文件。' : '<span class="warn">当前浏览器不支持直接写入磁盘，请选择其他方式。</span>',
    opfs: supports.opfs ? '数据先写入浏览器私有存储，刷新页面后可在下方“任务”中继续；完成后自动导出到下载文件夹。' : '<span class="warn">当前浏览器不支持。</span>',
    memory: '全部放在内存中，完成后一次性保存。文件超过 1–2 GB 可能导致页面崩溃。',
  };
  el.modeHint.innerHTML = hints[m];
  const fmt = (state.playlist?.isFmp4 ? 'mp4' : el.format.value).toUpperCase();
  const where = { direct: '点击后选择保存位置', opfs: '完成后自动保存到“下载”文件夹', memory: '完成后保存到“下载”文件夹' }[m];
  el.saveSummary.textContent = `${fmt} 格式 · ${where}`;
}
el.format.addEventListener('change', updateModeHint);
el.mode.addEventListener('change', updateModeHint);
if (!supports.direct) el.mode.value = supports.opfs ? 'opfs' : 'memory';
updateModeHint();

// ---------- 开始 / 续传 ----------
el.startBtn.addEventListener('click', async () => {
  if (state.current) return;
  const pl = state.playlist;
  const range = currentRange();
  if (!range) return updateRangeInfo();
  const format = pl.isFmp4 ? 'mp4' : el.format.value;
  const mode = el.mode.value;
  if (mode === 'direct' && !supports.direct) return log('当前浏览器不支持直接写入磁盘', 'error');
  if (mode === 'opfs' && !supports.opfs) return log('当前浏览器不支持浏览器存储', 'error');

  const filename = sanitize(el.filename.value || 'video') + '.' + format;
  let writer = null;
  try {
    // 必须在用户点击后立即弹出保存对话框
    if (mode === 'direct') writer = await DirectWriter.pick(filename, format);
  } catch (err) {
    if (err.name !== 'AbortError') log(`无法创建文件：${err.message}`, 'error');
    return;
  }

  const id = await sha1Hex([state.mediaUrl, range.from, range.to, format, mode].join('|'));
  const existing = await jobs.get(id);
  if (existing && existing.pos > 0 && existing.status !== 'done') {
    if (confirm(`发现该任务的未完成进度（${existing.pos}/${existing.total} 个切片），是否继续？\n选择“取消”将重新开始。`)) {
      return resumeJob(existing);
    }
    await discardJob(existing, true);
  }

  const job = {
    id,
    inputUrl: el.url.value.trim(),
    mediaUrl: state.mediaUrl,
    from: range.from,
    to: range.to,
    total: range.to - range.from,
    format,
    mode,
    filename,
    concurrency: clampInt(el.concurrency.value, 1, 32, 8),
    retries: clampInt(el.retries.value, 0, 20, 8),
    referer: state.referer || '',
    pos: 0,
    offset: 0,
    lastMapId: null,
    status: 'running',
    created: Date.now(),
  };
  if (mode === 'opfs') job.opfsName = `${id}.${format}`;
  if (mode === 'direct') job.fileHandle = writer.handle;
  run(job, pl.segments.slice(range.from, range.to), writer);
});

function clampInt(v, min, max, def) {
  const n = parseInt(v, 10);
  return isNaN(n) ? def : Math.min(max, Math.max(min, n));
}

async function resumeJob(job) {
  if (state.current) return log('已有任务在进行中', 'warn');
  try {
    log(`续传：重新获取播放列表 ${job.mediaUrl}`);
    await applyReferer(job.referer, [job.mediaUrl]);
    const pl = parsePlaylist(await fetchText(job.mediaUrl), job.mediaUrl);
    if (pl.type !== 'media') throw new Error('播放列表格式变化');
    await applyReferer(job.referer, playlistUrls(pl));
    const segs = pl.segments.slice(job.from, job.to);
    if (segs.length !== job.total) throw new Error(`播放列表已变化（切片数 ${segs.length}，原来 ${job.total}），无法续传`);
    let writer = null;
    if (job.mode === 'direct') writer = new DirectWriter(job.fileHandle);
    run(job, segs, writer);
  } catch (err) {
    el.progCard.classList.remove('hidden');
    el.progTitle.textContent = `无法继续 ${job.filename}`;
    el.progPct.textContent = '';
    notify(el.progMsg, explainFetchError(err), 'error');
  }
}

let pausedJob = null;
el.resumeBtn.addEventListener('click', () => pausedJob && resumeJob(pausedJob));

async function run(job, segments, writer) {
  pausedJob = null;
  const resuming = job.pos > 0;
  writer ||= job.mode === 'opfs' ? new OpfsWriter(job.opfsName) : job.mode === 'direct' ? new DirectWriter(job.fileHandle) : new MemoryWriter();
  state.current = { job, writer, dl: null, segments };
  setRunningUi(true);
  clearMsg(el.progMsg);
  el.progTitle.textContent = `正在下载 ${job.filename}`;
  el.progCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  const t0 = performance.now();

  try {
    if (resuming && job.mode === 'direct') log('正在打开已有文件（大文件需要先复制已写入部分，请稍候）…');
    await writer.open(job.offset);

    let transform = null;
    if (job.format === 'mp4' && !segments[0].map) {
      await loadMuxJs();
      const elapsed = segments.slice(0, job.pos).reduce((a, s) => a + s.duration, 0);
      const tm = new TsToMp4(elapsed, !resuming);
      transform = (u8, seg) => tm.push(u8, seg);
    }

    const dl = new Downloader({
      segments,
      writer,
      concurrency: job.concurrency,
      retries: job.retries,
      startPos: job.pos,
      lastMapId: job.lastMapId,
      transform,
      onCheckpoint: async (s) => {
        Object.assign(job, s);
        await jobs.put(job);
      },
    });
    state.current.dl = dl;
    dl.addEventListener('log', (e) => log(e.detail.msg, e.detail.level));
    let raf = 0;
    let lastDetail = null;
    dl.addEventListener('progress', (e) => {
      lastDetail = e.detail;
      if (!raf) raf = requestAnimationFrame(() => {
        raf = 0;
        renderProgress(dl, lastDetail, t0);
      });
    });

    log(`${resuming ? '继续' : '开始'}下载：${job.total} 个切片，并发 ${job.concurrency}，保存方式 ${job.mode}，格式 ${job.format.toUpperCase()}${resuming ? `，从 #${job.pos} 开始` : ''}`);
    if (job.mode === 'opfs') await jobs.put(job);
    renderProgress(dl, { done: job.pos, total: job.total, offset: job.offset, buffered: 0 }, t0);

    const result = await dl.run();
    Object.assign(job, { pos: result.pos, offset: result.offset, lastMapId: result.lastMapId });

    if (result.finished) {
      renderProgress(dl, { done: job.total, total: job.total, offset: job.offset, buffered: 0 }, t0);
      const r = await writer.finish(job.filename, job.format);
      el.progTitle.textContent = '下载完成';
      const doneText = `已保存 ${r.name}（${fmtBytes(job.offset)}，用时 ${fmtTime((performance.now() - t0) / 1000)}）`;
      if (job.mode === 'opfs') {
        job.status = 'done';
        await jobs.put(job);
        notify(el.progMsg, `${doneText}。文件在浏览器的“下载”中；确认保存好后，可在下方“下载任务”里删除浏览器缓存。`, 'ok');
      } else {
        notify(el.progMsg, doneText, 'ok');
        await jobs.delete(job.id);
      }
    } else if (state.current.cancelled) {
      await writer.discard();
      await discardJob(job, true);
      el.progTitle.textContent = '已取消';
      notify(el.progMsg, '已取消，已下载的数据已删除', 'warn');
    } else {
      await writer.suspend();
      job.status = 'paused';
      if (job.mode !== 'memory') await jobs.put(job);
      el.progTitle.textContent = '已暂停';
      log(`已暂停：${job.pos}/${job.total} 个切片，已写入 ${fmtBytes(job.offset)}`, 'warn');
      if (job.mode !== 'memory') pausedJob = job;
    }
  } catch (err) {
    el.progTitle.textContent = '下载出错';
    let text = explainFetchError(err);
    try {
      await writer.suspend();
      job.status = 'paused';
      if (job.mode !== 'memory' && job.pos > 0) {
        await jobs.put(job);
        text += ' 进度已保存，排除问题后可在下方“下载任务”里继续。';
      }
    } catch {}
    notify(el.progMsg, text, 'error');
  } finally {
    state.current = null;
    setRunningUi(false);
    el.resumeBtn.classList.toggle('hidden', !pausedJob);
    refreshJobs();
  }
}

function renderProgress(dl, d, t0) {
  const pct = d.total ? (d.done / d.total) * 100 : 0;
  el.bar.style.width = pct.toFixed(2) + '%';
  const speed = dl.speed();
  const fetched = Math.max(1, d.done - dl.startPos + d.buffered);
  const avgSeg = dl.bytesDownloaded / fetched;
  const eta = speed > 0 ? ((d.total - d.done) * avgSeg) / speed : Infinity;
  el.progPct.textContent = pct.toFixed(1) + '%';
  el.stats.innerHTML = `
    <span>切片 <b>${d.done}/${d.total}</b></span>
    <span>已写入 <b>${fmtBytes(d.offset)}</b></span>
    <span>速度 <b>${fmtBytes(speed)}/s</b></span>
    <span>剩余 <b>${fmtTime(eta)}</b></span>
    <span>已用 <b>${fmtTime((performance.now() - t0) / 1000)}</b></span>`;
}

function setRunningUi(running) {
  el.progCard.classList.remove('hidden');
  el.startBtn.disabled = running;
  el.startBtn.textContent = running ? '下载中…' : '开始下载';
  el.parseBtn.disabled = running;
  el.pauseBtn.classList.toggle('hidden', !running || state.current?.job.mode === 'memory'); // 内存模式无法续传
  el.cancelBtn.classList.toggle('hidden', !running);
  el.resumeBtn.classList.add('hidden');
  el.pauseBtn.disabled = false;
  document.querySelectorAll('#jobs button').forEach((b) => (b.disabled = running));
}

el.pauseBtn.addEventListener('click', () => {
  if (!state.current?.dl) return;
  el.pauseBtn.disabled = true;
  log('正在暂停…');
  state.current.dl.stop();
});

el.cancelBtn.addEventListener('click', () => {
  if (!state.current) return;
  if (!confirm('确定取消并删除已下载的数据？')) return;
  state.current.cancelled = true;
  state.current.dl?.stop();
});

async function discardJob(job, silent) {
  try {
    if (job.mode === 'opfs') await deleteOpfsFile(job.opfsName);
    await jobs.delete(job.id);
  } catch (err) {
    if (!silent) log(`删除失败：${err.message}`, 'error');
  }
}

window.addEventListener('beforeunload', (e) => {
  if (state.current) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// ---------- 任务列表 ----------
async function refreshJobs() {
  let list = [];
  try {
    list = (await jobs.all()).sort((a, b) => b.updated - a.updated);
  } catch {}
  // 清理没有任务记录的 OPFS 残留文件
  const files = await listOpfsFiles().catch(() => []);
  const known = new Set(list.map((j) => j.opfsName).filter(Boolean));
  const orphans = files.filter((f) => !known.has(f.name));
  const sizes = Object.fromEntries(files.map((f) => [f.name, f.size]));

  el.jobs.innerHTML = '';
  for (const job of list) {
    const row = document.createElement('div');
    row.className = 'job';
    const done = job.status === 'done';
    const size = job.opfsName ? sizes[job.opfsName] ?? job.offset : job.offset;
    row.innerHTML = `<div class="meta">
        <div></div>
        <div>${done ? '已完成（缓存在浏览器中）' : `已下载 ${job.pos}/${job.total} 个切片`} · ${fmtBytes(size)} · ${job.mode === 'opfs' ? '浏览器存储' : '直接写入磁盘'} · ${new Date(job.updated).toLocaleString()}</div>
      </div>`;
    row.querySelector('.meta div').textContent = job.filename;
    const btn = (text, cls, fn) => {
      const b = document.createElement('button');
      b.className = 'small ' + cls;
      b.textContent = text;
      b.disabled = !!state.current;
      b.onclick = fn;
      row.appendChild(b);
    };
    if (done) {
      btn('再次导出', '', async () => {
        const f = await getOpfsFile(job.opfsName);
        triggerDownload(new File([f], job.filename), job.filename);
      });
    } else {
      btn('继续', 'primary', () => resumeJob(job));
    }
    btn(done ? '删除缓存' : '删除', 'danger', async () => {
      if (!confirm(done ? '确认已保存好文件，删除浏览器中的缓存？' : '删除该任务及已下载的数据？')) return;
      await discardJob(job);
      refreshJobs();
    });
    el.jobs.appendChild(row);
  }
  if (orphans.length) {
    const row = document.createElement('div');
    row.className = 'job';
    row.innerHTML = `<div class="meta"><div>残留缓存文件</div><div>${orphans.length} 个，共 ${fmtBytes(orphans.reduce((a, f) => a + f.size, 0))}</div></div>`;
    const b = document.createElement('button');
    b.className = 'small danger';
    b.textContent = '清理';
    b.disabled = !!state.current;
    b.onclick = async () => {
      for (const f of orphans) await deleteOpfsFile(f.name);
      refreshJobs();
    };
    row.appendChild(b);
    el.jobs.appendChild(row);
  }
  el.jobsCard.classList.toggle('hidden', !list.length && !orphans.length);

  if (navigator.storage?.estimate) {
    const { usage, quota } = await navigator.storage.estimate();
    el.storageInfo.textContent = `浏览器存储：已用 ${fmtBytes(usage)} / 可用上限约 ${fmtBytes(quota)}`;
  }
}

// 支持 ?url= 参数直接填入
const qp = new URLSearchParams(location.search).get('url');
if (qp) el.url.value = qp;
// 兜底：把未捕获的错误显示在日志里，而不是静默失败
window.addEventListener('unhandledrejection', (e) => log(`出错：${e.reason?.message || e.reason}`, 'error'));
window.addEventListener('error', (e) => log(`出错：${e.message}`, 'error'));

refreshJobs();
refreshHelper();
