// 三种落盘方式
//  direct : File System Access API 直接写到用户选择的文件（Chrome/Edge），不占双倍空间
//  opfs   : 浏览器私有文件系统，原地写入可随时 flush，刷新/崩溃后可续传；完成后再导出（导出时临时占双倍空间）
//  memory : 内存 Blob，兜底方案，仅适合小文件

export const supports = {
  direct: typeof window !== 'undefined' && 'showSaveFilePicker' in window,
  opfs: typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory && typeof Worker !== 'undefined',
};

const MIME = { ts: 'video/mp2t', mp4: 'video/mp4' };

export class DirectWriter {
  durable = false; // 写入的是临时 .crswap 文件，close 后才生效，因此只能在“暂停”时提交
  offset = 0;

  constructor(handle) {
    this.handle = handle;
  }

  static async pick(suggestedName, ext) {
    const handle = await window.showSaveFilePicker({
      suggestedName,
      types: [{ description: ext.toUpperCase() + ' 视频', accept: { [MIME[ext]]: ['.' + ext] } }],
    });
    return new DirectWriter(handle);
  }

  async ensurePermission() {
    const opts = { mode: 'readwrite' };
    if ((await this.handle.queryPermission?.(opts)) === 'granted') return;
    if ((await this.handle.requestPermission?.(opts)) !== 'granted') throw new Error('没有获得文件写入权限');
  }

  async open(offset = 0) {
    await this.ensurePermission();
    // keepExistingData 会把已有内容复制到临时文件，大文件续传时需要等待一会
    this.w = await this.handle.createWritable({ keepExistingData: offset > 0 });
    if (offset > 0) {
      await this.w.truncate(offset);
      await this.w.seek(offset);
    }
    this.offset = offset;
  }

  async write(u8) {
    await this.w.write(u8);
    this.offset += u8.byteLength;
  }

  async checkpoint() {}

  /** 暂停：提交已写入的内容，之后可用 open(offset) 继续 */
  async suspend() {
    if (this.w) await this.w.close();
    this.w = null;
  }

  async finish() {
    await this.suspend();
    return { saved: true, name: this.handle.name };
  }

  async discard() {
    try {
      await this.w?.abort();
    } catch {}
    this.w = null;
  }
}

export class OpfsWriter {
  durable = true;
  offset = 0;

  constructor(name) {
    this.name = name;
    this.seq = 0;
    this.pending = new Map();
  }

  call(cmd, data = {}, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, cmd, ...data }, transfer);
    });
  }

  async open(offset = 0) {
    // 申请持久化存储（防止浏览器空间紧张时清理缓存）。Firefox 会弹出询问并等待用户点击，因此不等待结果
    navigator.storage.persist?.().catch(() => {});
    this.worker = new Worker(new URL('./opfs-worker.js', import.meta.url));
    this.worker.onmessage = (e) => {
      const p = this.pending.get(e.data.id);
      if (!p) return;
      this.pending.delete(e.data.id);
      e.data.error ? p.reject(new Error(e.data.error)) : p.resolve(e.data.result);
    };
    this.offset = await this.call('open', { name: this.name, offset });
  }

  async write(u8) {
    // 转移所有权，避免复制大块内存
    const buf = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
    this.offset = await this.call('write', { buf, off: 0, len: u8.byteLength }, [buf]);
  }

  async checkpoint() {
    await this.call('flush');
  }

  async suspend() {
    if (!this.worker) return;
    await this.call('close');
    this.worker.terminate();
    this.worker = null;
  }

  async finish(downloadName, ext) {
    await this.suspend();
    const file = await getOpfsFile(this.name);
    triggerDownload(new File([file], downloadName, { type: MIME[ext] }), downloadName);
    return { saved: true, name: downloadName, opfsName: this.name };
  }

  async discard() {
    await this.suspend().catch(() => {});
    await deleteOpfsFile(this.name);
  }
}

export class MemoryWriter {
  durable = false;
  offset = 0;
  parts = [];

  async open() {}

  async write(u8) {
    this.parts.push(new Blob([u8]));
    this.offset += u8.byteLength;
  }

  async checkpoint() {}

  async suspend() {}

  async finish(downloadName, ext) {
    const blob = new Blob(this.parts, { type: MIME[ext] });
    this.parts = [];
    triggerDownload(blob, downloadName);
    return { saved: true, name: downloadName };
  }

  async discard() {
    this.parts = [];
  }
}

export function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // 大文件需要时间交给下载管理器，延迟释放
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
}

export async function getOpfsFile(name) {
  const root = await navigator.storage.getDirectory();
  return (await root.getFileHandle(name)).getFile();
}

export async function deleteOpfsFile(name) {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(name);
  } catch {}
}

export async function listOpfsFiles() {
  if (!supports.opfs) return [];
  const root = await navigator.storage.getDirectory();
  const out = [];
  for await (const [name, h] of root.entries()) {
    if (h.kind === 'file') {
      try {
        const f = await h.getFile();
        out.push({ name, size: f.size });
      } catch {
        out.push({ name, size: 0 }); // 正在被写入时可能无法读取
      }
    }
  }
  return out;
}
