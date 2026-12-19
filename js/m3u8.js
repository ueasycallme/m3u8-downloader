// M3U8 解析：支持主播放列表（Master）与媒体播放列表（Media）
// 解析 #EXTINF / #EXT-X-KEY / #EXT-X-MAP / #EXT-X-BYTERANGE / #EXT-X-DISCONTINUITY 等

/** 解析 `KEY=VALUE,KEY="VALUE"` 形式的属性列表 */
export function parseAttrs(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function resolve(uri, base) {
  return new URL(uri, base).href;
}

function hexToBytes(hex) {
  hex = hex.replace(/^0x/i, '');
  if (hex.length % 2) hex = '0' + hex;
  const out = new Uint8Array(16);
  const bytes = hex.match(/../g).map((h) => parseInt(h, 16));
  out.set(bytes.slice(-16), 16 - Math.min(16, bytes.length));
  return out;
}

function parseByteRange(str, prevEnd) {
  const [len, off] = str.split('@');
  const length = parseInt(len, 10);
  const offset = off !== undefined ? parseInt(off, 10) : prevEnd || 0;
  return { length, offset };
}

/**
 * @param {string} text  m3u8 文本
 * @param {string} baseUrl  该 m3u8 的地址，用于补全相对路径
 */
export function parsePlaylist(text, baseUrl) {
  const lines = text.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) {
    throw new Error('不是有效的 M3U8 文件（缺少 #EXTM3U 头）');
  }

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    return parseMaster(lines, baseUrl);
  }
  return parseMedia(lines, baseUrl);
}

function parseMaster(lines, baseUrl) {
  const variants = [];
  const media = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttrs(line.slice(18));
      let j = i + 1;
      while (j < lines.length && lines[j].startsWith('#')) j++;
      if (j < lines.length) {
        variants.push({
          url: resolve(lines[j], baseUrl),
          bandwidth: parseInt(a.BANDWIDTH || a['AVERAGE-BANDWIDTH'] || '0', 10),
          resolution: a.RESOLUTION || '',
          codecs: a.CODECS || '',
          audioGroup: a.AUDIO || '',
        });
        i = j;
      }
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(line.slice(13));
      if (a.URI) {
        media.push({
          type: a.TYPE,
          groupId: a['GROUP-ID'] || '',
          name: a.NAME || a.LANGUAGE || a['GROUP-ID'] || '',
          language: a.LANGUAGE || '',
          url: resolve(a.URI, baseUrl),
        });
      }
    }
  }
  variants.sort((x, y) => y.bandwidth - x.bandwidth);
  return { type: 'master', variants, media };
}

function parseMedia(lines, baseUrl) {
  const segments = [];
  let mediaSequence = 0;
  let targetDuration = 0;
  let endList = false;
  let playlistType = '';
  let key = null; // 当前生效的 EXT-X-KEY
  let map = null; // 当前生效的 EXT-X-MAP
  let pendingDuration = null;
  let pendingTitle = '';
  let pendingByteRange = null;
  let discontinuity = false;
  let lastRangeEnd = {};
  let t = 0;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice(22), 10) || 0;
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.slice(22)) || 0;
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      endList = true;
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice(21);
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(line.slice(11));
      const method = (a.METHOD || 'NONE').toUpperCase();
      key = method === 'NONE'
        ? null
        : {
            method,
            uri: a.URI ? resolve(a.URI, baseUrl) : '',
            iv: a.IV ? hexToBytes(a.IV) : null,
            keyFormat: a.KEYFORMAT || 'identity',
          };
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(line.slice(11));
      map = {
        url: resolve(a.URI, baseUrl),
        byterange: a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null,
      };
      map.id = map.url + (map.byterange ? `@${map.byterange.offset}-${map.byterange.length}` : '');
    } else if (line.startsWith('#EXTINF:')) {
      const rest = line.slice(8);
      const comma = rest.indexOf(',');
      pendingDuration = parseFloat(comma >= 0 ? rest.slice(0, comma) : rest) || 0;
      pendingTitle = comma >= 0 ? rest.slice(comma + 1) : '';
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = line.slice(17);
    } else if (line.startsWith('#EXT-X-DISCONTINUITY') && !line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE')) {
      discontinuity = true;
    } else if (!line.startsWith('#')) {
      if (pendingDuration === null) continue; // 没有 EXTINF 的行忽略
      const url = resolve(line, baseUrl);
      const seq = mediaSequence + segments.length;
      let byterange = null;
      if (pendingByteRange) {
        byterange = parseByteRange(pendingByteRange, lastRangeEnd[url]);
        lastRangeEnd[url] = byterange.offset + byterange.length;
      }
      segments.push({
        index: segments.length,
        seq,
        url,
        title: pendingTitle,
        duration: pendingDuration,
        start: t,
        end: t + pendingDuration,
        key,
        map,
        byterange,
        discontinuity,
      });
      t += pendingDuration;
      pendingDuration = null;
      pendingTitle = '';
      pendingByteRange = null;
      discontinuity = false;
    }
  }

  const methods = new Set(segments.filter((s) => s.key).map((s) => s.key.method));
  return {
    type: 'media',
    segments,
    mediaSequence,
    targetDuration,
    endList,
    playlistType,
    totalDuration: t,
    encrypted: methods.size > 0,
    encryptionMethods: [...methods],
    isFmp4: segments.some((s) => s.map),
    hasDiscontinuity: segments.some((s) => s.discontinuity),
  };
}

/** 选出与时间段 [tStart, tEnd) 有交集的切片下标区间 [from, to)（to 不含） */
export function selectRange(segments, tStart, tEnd) {
  let from = -1;
  let to = -1;
  for (const s of segments) {
    if (s.end > tStart && s.start < tEnd) {
      if (from < 0) from = s.index;
      to = s.index + 1;
    }
  }
  if (from < 0) return null;
  return { from, to };
}
