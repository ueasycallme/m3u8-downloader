// OPFS 写入 Worker：使用同步访问句柄原地写入，可 flush 持久化，支持断点续传
let handle = null;
let offset = 0;

self.onmessage = async (e) => {
  const { id, cmd } = e.data;
  try {
    let result;
    switch (cmd) {
      case 'open': {
        const root = await navigator.storage.getDirectory();
        const fh = await root.getFileHandle(e.data.name, { create: true });
        handle = await fh.createSyncAccessHandle();
        offset = e.data.offset || 0;
        handle.truncate(offset);
        result = offset;
        break;
      }
      case 'write': {
        const buf = new Uint8Array(e.data.buf, e.data.off, e.data.len);
        let written = 0;
        while (written < buf.byteLength) {
          const n = handle.write(buf.subarray(written), { at: offset + written });
          if (!n) throw new Error('写入失败（磁盘空间或浏览器存储配额不足？）');
          written += n;
        }
        offset += written;
        result = offset;
        break;
      }
      case 'flush':
        handle.flush();
        break;
      case 'close':
        if (handle) {
          handle.flush();
          handle.close();
          handle = null;
        }
        break;
      default:
        throw new Error('unknown cmd ' + cmd);
    }
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: (err && err.message) || String(err) });
  }
};
