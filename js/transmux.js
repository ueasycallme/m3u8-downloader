// TS → MP4（fragmented MP4）流式转封装，基于 mux.js，逐切片处理，内存占用不随文件增长
import { concat } from './engine.js';

let loading = null;
export function loadMuxJs() {
  if (window.muxjs) return Promise.resolve(window.muxjs);
  loading ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = new URL('../vendor/mux.min.js', import.meta.url).href;
    s.onload = () => resolve(window.muxjs);
    s.onerror = () => {
      loading = null;
      reject(new Error('mux.js 加载失败'));
    };
    document.head.appendChild(s);
  });
  return loading;
}

export class TsToMp4 {
  /**
   * @param {number} baseSeconds  输出时间轴起点（续传时为已写入内容的时长）
   * @param {boolean} needInit    是否需要写入 MP4 初始化头（ftyp+moov）
   */
  constructor(baseSeconds = 0, needInit = true) {
    this.needInit = needInit;
    this.elapsed = baseSeconds;
    this.create(baseSeconds);
  }

  create(baseSeconds) {
    this.out = [];
    this.tm = new window.muxjs.mp4.Transmuxer({
      remux: true,
      keepOriginalTimestamps: false,
      baseMediaDecodeTime: Math.round(baseSeconds * 90000),
    });
    this.tm.on('data', (seg) => {
      if (this.needInit) {
        this.out.push(seg.initSegment);
        this.needInit = false;
      }
      this.out.push(seg.data);
    });
  }

  /** 输入一个 TS 切片，返回对应的 MP4 片段（moof+mdat） */
  push(u8, seg) {
    // 编码参数跳变点：时间戳会重置，重建转封装器并接在已写入时长之后
    if (seg.discontinuity && this.started) this.create(this.elapsed);
    this.started = true;
    this.tm.push(u8);
    this.tm.flush();
    this.elapsed += seg.duration;
    const parts = this.out;
    this.out = [];
    return parts.length ? concat(parts) : null;
  }
}
