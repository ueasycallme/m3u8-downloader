// 下载引擎：并发拉取 + 有界滑动窗口 + 单线程按序写盘 + 重试 + 断点
//
//   下载 worker × N ──(index, bytes)──▶ 乱序缓存 Map ──▶ 写盘循环按 nextToWrite 顺序取出
//          ▲                                                    │
//          └──────── 窗口背压：nextFetch < writePos + window ◀───┘

export class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status}`);
    this.status = status;
    this.url = url;
  }
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    }, { once: true });
  });

function seqToIv(seq) {
  const iv = new Uint8Array(16);
  const view = new DataView(iv.buffer);
  // 媒体序号写入低 8 字节（大端），足够覆盖实际场景
  view.setUint32(8, Math.floor(seq / 2 ** 32));
  view.setUint32(12, seq >>> 0);
  return iv;
}

/** 某些站点把 TS 伪装成图片（前面塞 PNG/JPG 头），找到 0x47 同步字节后截掉前缀 */
function stripFakeHeader(u8) {
  if (u8[0] === 0x47 && (u8.length < 189 || u8[188] === 0x47)) return u8;
  const limit = Math.min(u8.length - 377, 1 << 16);
  for (let i = 0; i < limit; i++) {
    if (u8[i] === 0x47 && u8[i + 188] === 0x47 && u8[i + 376] === 0x47) return u8.subarray(i);
  }
  return u8;
}

/**
 * 带超时、指数退避重试、截断校验的 fetch
 * @returns {Promise<Uint8Array>}
 */
export async function fetchBytes(url, { range = null, retries = 8, timeout = 30000, signal, onRetry } = {}) {
  for (let attempt = 0; ; attempt++) {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(signal.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctl.abort(new Error('请求超时')), timeout);
    try {
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      const headers = range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : undefined;
      const res = await fetch(url, { signal: ctl.signal, headers });
      if (!res.ok) throw new HttpError(res.status, url);
      const buf = new Uint8Array(await res.arrayBuffer());
      // 截断校验：实际字节数小于 Content-Length 视为残片
      // （大于时一般是 gzip 等压缩传输解压后的结果，属正常）
      const cl = parseInt(res.headers.get('content-length') || '0', 10);
      if (cl && buf.byteLength < cl) throw new Error(`数据不完整 ${buf.byteLength}/${cl}`);
      if (range && res.status === 200 && buf.byteLength > range.length) {
        return buf.subarray(range.offset, range.offset + range.length); // 服务器忽略了 Range
      }
      return buf;
    } catch (err) {
      if (signal?.aborted) throw signal.reason || err;
      const status = err instanceof HttpError ? err.status : 0;
      // 403/404 等多为永久错误，少试几次即放弃
      const permanent = status >= 400 && status < 500 && status !== 408 && status !== 429;
      if (attempt >= (permanent ? Math.min(2, retries) : retries)) throw err;
      const delay = Math.min(30000, 500 * 2 ** attempt) + Math.random() * 300;
      onRetry?.(err, attempt + 1, delay);
      await sleep(delay, signal);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

export class Downloader extends EventTarget {
  /**
   * @param {object} o
   * @param {Array}  o.segments      要下载的切片（已按时间段筛选）
   * @param {object} o.writer        写入器：write / checkpoint / durable
   * @param {number} o.concurrency   并发数
   * @param {number} o.windowSize    窗口大小（最多超前缓存的切片数）
   * @param {number} o.retries
   * @param {number} o.startPos      断点续传：从第几个切片开始（相对 segments）
   * @param {string|null} o.lastMapId 断点续传：已写入的 EXT-X-MAP
   * @param {(u8:Uint8Array, seg:object)=>Uint8Array} [o.transform] 写盘前的转换（如 TS→MP4）
   * @param {(state:object)=>Promise<void>} [o.onCheckpoint] 已持久化后回调，用于保存进度
   */
  constructor(o) {
    super();
    Object.assign(this, {
      concurrency: 8,
      retries: 8,
      startPos: 0,
      lastMapId: null,
      transform: null,
      onCheckpoint: null,
      checkpointEvery: 3000,
    }, o);
    this.windowSize = Math.max(this.concurrency, o.windowSize || this.concurrency * 2);
    this.pos = this.startPos;
    this.keyCache = new Map();
    this.mapCache = new Map();
    this.stopped = false;
    this.bytesDownloaded = 0;
    this.speedSamples = [];
  }

  log(msg, level = 'info') {
    this.dispatchEvent(new CustomEvent('log', { detail: { msg, level } }));
  }

  /** 暂停/取消：中止进行中的请求，写盘循环在当前切片后退出 */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.controller?.abort(new DOMException('已暂停', 'AbortError'));
    this._wakeAll?.();
  }

  speed() {
    const now = performance.now();
    this.speedSamples = this.speedSamples.filter((s) => now - s.t < 5000);
    if (this.speedSamples.length < 2) return 0;
    const first = this.speedSamples[0];
    const bytes = this.speedSamples.reduce((a, s) => a + s.b, 0) - first.b;
    return bytes / ((now - first.t) / 1000 || 1);
  }

  async getKey(seg, signal) {
    const { uri } = seg.key;
    if (!this.keyCache.has(uri)) {
      const p = (async () => {
        const raw = await fetchBytes(uri, { retries: this.retries, signal });
        if (raw.byteLength !== 16) throw new Error(`密钥长度异常（${raw.byteLength} 字节，应为 16）`);
        return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      })();
      this.keyCache.set(uri, p);
      p.catch(() => this.keyCache.delete(uri));
    }
    return this.keyCache.get(uri);
  }

  async decrypt(data, seg, signal) {
    if (!seg.key) return data;
    if (seg.key.method !== 'AES-128') {
      throw new Error(`不支持的加密方式 ${seg.key.method}（SAMPLE-AES / DRM 无法在浏览器中解密）`);
    }
    const key = await this.getKey(seg, signal);
    const iv = seg.key.iv || seqToIv(seg.seq);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data));
  }

  async fetchSegment(seg, signal) {
    let data = await fetchBytes(seg.url, {
      range: seg.byterange,
      retries: this.retries,
      signal,
      onRetry: (err, n, delay) =>
        this.log(`切片 #${seg.index} 失败（${err.message}），${(delay / 1000).toFixed(1)}s 后第 ${n} 次重试`, 'warn'),
    });
    this.bytesDownloaded += data.byteLength;
    this.speedSamples.push({ t: performance.now(), b: data.byteLength });
    data = await this.decrypt(data, seg, signal);
    if (!seg.map) data = stripFakeHeader(data);
    return data;
  }

  async getMap(seg, signal) {
    const { map } = seg;
    if (!this.mapCache.has(map.id)) {
      const p = fetchBytes(map.url, { range: map.byterange, retries: this.retries, signal });
      this.mapCache.set(map.id, p);
      p.catch(() => this.mapCache.delete(map.id));
    }
    return this.mapCache.get(map.id);
  }

  async run() {
    const { segments, writer } = this;
    const total = segments.length;
    this.controller = new AbortController();
    const { signal } = this.controller;

    const results = new Map(); // index -> { data } | { error }
    const resultWaiters = new Map(); // index -> resolve
    let windowWaiters = [];
    let nextFetch = this.pos;
    let writePos = this.pos;
    let lastCheckpoint = performance.now();
    let checkpointedPos = this.pos;

    const wakeWindow = () => {
      const ws = windowWaiters;
      windowWaiters = [];
      ws.forEach((r) => r());
    };
    this._wakeAll = () => {
      wakeWindow();
      resultWaiters.forEach((r) => r());
      resultWaiters.clear();
    };
    const deliver = (i, r) => {
      results.set(i, r);
      const w = resultWaiters.get(i);
      if (w) {
        resultWaiters.delete(i);
        w();
      }
    };
    const waitResult = (i) =>
      results.has(i) || this.stopped ? Promise.resolve() : new Promise((r) => resultWaiters.set(i, r));

    const worker = async () => {
      while (!this.stopped) {
        // 窗口背压：头部慢切片没写完时，最多超前 windowSize 个
        while (!this.stopped && nextFetch < total && nextFetch >= writePos + this.windowSize) {
          await new Promise((r) => windowWaiters.push(r));
        }
        if (this.stopped || nextFetch >= total) return;
        const i = nextFetch++;
        try {
          deliver(i, { data: await this.fetchSegment(segments[i], signal) });
        } catch (error) {
          deliver(i, { error });
          return;
        }
      }
    };

    const checkpoint = async (force) => {
      if (!writer.durable || !this.onCheckpoint) return;
      if (!force && performance.now() - lastCheckpoint < this.checkpointEvery) return;
      if (writePos === checkpointedPos) return;
      await writer.checkpoint(); // 先刷盘，再记录进度
      checkpointedPos = writePos;
      lastCheckpoint = performance.now();
      await this.onCheckpoint({ pos: writePos, offset: writer.offset, lastMapId: this.lastMapId });
    };

    const writeLoop = async () => {
      while (writePos < total) {
        await waitResult(writePos);
        if (this.stopped) return;
        const r = results.get(writePos);
        results.delete(writePos);
        if (r.error) {
          if (r.error.name === 'AbortError') throw r.error;
          const e = new Error(`切片 #${writePos} 处理失败：${r.error.message || r.error}`);
          e.cause = r.error;
          throw e;
        }
        const seg = segments[writePos];

        const parts = [];
        if (seg.map && seg.map.id !== this.lastMapId) {
          parts.push(await this.getMap(seg, signal));
          this.lastMapId = seg.map.id;
        }
        parts.push(r.data);
        let out = parts.length === 1 ? parts[0] : concat(parts);
        if (this.transform) out = this.transform(out, seg, writePos);
        if (out && out.byteLength) await writer.write(out);

        writePos++;
        this.pos = writePos;
        wakeWindow();
        this.dispatchEvent(new CustomEvent('progress', {
          detail: { done: writePos, total, offset: writer.offset, buffered: results.size },
        }));
        await checkpoint(false);
      }
    };

    const workers = Array.from({ length: this.concurrency }, worker);
    let error = null;
    try {
      await writeLoop();
    } catch (err) {
      error = err;
    }
    const finished = !error && writePos >= total;
    this.stop();
    await Promise.allSettled(workers);
    if (!finished) {
      try {
        await checkpoint(true);
      } catch (e) {
        this.log(`保存进度失败：${e.message}`, 'error');
      }
    }
    if (error && error.name !== 'AbortError') throw error;
    return { finished, pos: writePos, offset: writer.offset, lastMapId: this.lastMapId };
  }
}

export function concat(parts) {
  const len = parts.reduce((a, p) => a + p.byteLength, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}
