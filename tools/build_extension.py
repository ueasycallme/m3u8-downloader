#!/usr/bin/env python3
"""
构建 M3U8 下载助手扩展。

用法:
    python3 tools/build_extension.py            # 读取 extension/config.json
    python3 tools/build_extension.py --release  # 不包含 localhost / 127.0.0.1（提交商店用）

输出:
    dist/extension-chrome/     Chrome / Edge / 其他 Chromium 内核浏览器（可直接“加载已解压的扩展”）
    dist/extension-firefox/    Firefox
    dist/extension-safari/     Safari（在 Mac 上用 xcrun safari-web-extension-converter 转换）
    dist/m3u8-helper-<浏览器>-<版本>.zip   提交商店用的压缩包
"""
import argparse
import json
import shutil
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / 'extension' / 'src'
DIST = ROOT / 'dist'
SRC_FILES = ['background.js', 'content.js', 'popup.html', 'popup.js']


def make_icons(out: Path):
    """生成图标：蓝底圆角方块 + 白色下载箭头。需要 Pillow；没有时使用源码目录里的现成图标。"""
    out.mkdir(parents=True, exist_ok=True)
    prebuilt = SRC / 'icons'
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        for f in prebuilt.glob('*.png'):
            shutil.copy(f, out / f.name)
        return
    for size in (16, 32, 48, 128):
        s = size * 4  # 超采样后缩小，边缘更平滑
        img = Image.new('RGBA', (s, s), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)
        d.rounded_rectangle([0, 0, s - 1, s - 1], radius=s * 0.22, fill=(37, 99, 235, 255))
        w = s * 0.12
        cx = s / 2
        d.rectangle([cx - w / 2, s * 0.18, cx + w / 2, s * 0.58], fill='white')
        d.polygon([(cx - s * 0.24, s * 0.46), (cx + s * 0.24, s * 0.46), (cx, s * 0.72)], fill='white')
        d.rectangle([s * 0.22, s * 0.78, s * 0.78, s * 0.78 + w * 0.8], fill='white')
        img = img.resize((size, size), Image.LANCZOS)
        img.save(out / f'icon{size}.png')
        img.save(prebuilt / f'icon{size}.png')


def cors_rules(hosts):
    return [{
        'id': 1,
        'priority': 1,
        'action': {
            'type': 'modifyHeaders',
            'responseHeaders': [
                {'header': 'access-control-allow-origin', 'operation': 'set', 'value': '*'},
                {'header': 'access-control-allow-headers', 'operation': 'set', 'value': '*'},
                {'header': 'access-control-allow-methods', 'operation': 'set', 'value': '*'},
                {'header': 'access-control-expose-headers', 'operation': 'set', 'value': '*'},
                {'header': 'access-control-allow-credentials', 'operation': 'remove'},
            ],
        },
        'condition': {
            # 只有从下载器网站发起的请求才放行跨域，其他网站不受影响
            'initiatorDomains': hosts,
            'resourceTypes': ['xmlhttprequest'],
        },
    }]


def base_manifest(cfg, hosts):
    return {
        'manifest_version': 3,
        'name': cfg['name'],
        'short_name': cfg.get('short_name', cfg['name']),
        'description': cfg['description'],
        'version': cfg['version'],
        'permissions': ['declarativeNetRequestWithHostAccess'],
        'host_permissions': ['<all_urls>'],
        'declarative_net_request': {
            'rule_resources': [{'id': 'cors', 'enabled': True, 'path': 'rules.json'}],
        },
        'content_scripts': [{
            'matches': [f'*://{h}/*' for h in hosts],
            'js': ['content.js'],
            'run_at': 'document_start',
            'all_frames': False,
        }],
        'action': {
            'default_title': cfg['name'],
            'default_popup': 'popup.html',
            'default_icon': {str(s): f'icons/icon{s}.png' for s in (16, 32, 48)},
        },
        'icons': {str(s): f'icons/icon{s}.png' for s in (16, 32, 48, 128)},
    }


def build(target, cfg, hosts, release):
    out = DIST / f'extension-{target}'
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    for f in SRC_FILES:
        shutil.copy(SRC / f, out / f)
    make_icons(out / 'icons')
    (out / 'site-hosts.js').write_text(
        '// 由 tools/build_extension.py 生成：允许使用本扩展的下载器网站\n'
        f'const SITE_HOSTS = {json.dumps(hosts)};\n', encoding='utf-8')
    (out / 'rules.json').write_text(json.dumps(cors_rules(hosts), indent=2), encoding='utf-8')

    m = base_manifest(cfg, hosts)
    if target == 'firefox':
        m['background'] = {'scripts': ['site-hosts.js', 'background.js']}
        m['browser_specific_settings'] = {
            'gecko': {
                'id': cfg['gecko_id'],
                'strict_min_version': '128.0',
                'data_collection_permissions': {'required': ['none']},
            },
        }
    elif target == 'safari':
        m['background'] = {'scripts': ['site-hosts.js', 'background.js'], 'persistent': False}
    else:
        m['background'] = {'service_worker': 'background.js'}
        m['minimum_chrome_version'] = '111'
    (out / 'manifest.json').write_text(json.dumps(m, ensure_ascii=False, indent=2), encoding='utf-8')

    zip_path = DIST / f'm3u8-helper-{target}-{cfg["version"]}{"" if release else "-dev"}.zip'
    with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as z:
        for f in sorted(out.rglob('*')):
            if f.is_file():
                z.write(f, f.relative_to(out).as_posix())
    print(f'  {target:8s} -> {out.relative_to(ROOT)}  |  {zip_path.relative_to(ROOT)}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--release', action='store_true', help='不包含本地开发地址（提交商店时使用）')
    args = ap.parse_args()

    cfg = json.loads((ROOT / 'extension' / 'config.json').read_text(encoding='utf-8'))
    hosts = list(cfg['site_hosts'])
    if cfg.get('include_dev_hosts') and not args.release:
        hosts += cfg.get('dev_hosts', [])
    if any('example' in h or 'your-github-name' in h for h in cfg['site_hosts']):
        print('提示：extension/config.json 里的 site_hosts 还是示例域名，上架前请改成你自己的域名。')
    print(f'生效网站：{", ".join(hosts)}')
    for t in ('chrome', 'firefox', 'safari'):
        build(t, cfg, hosts, args.release)


if __name__ == '__main__':
    main()
