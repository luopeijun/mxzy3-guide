#!/usr/bin/env python3
"""把某个桌面版本的 win-unpacked 打成免安装 zip。

用法：python scripts/pack_zip.py <full|lite>
产物：release-full/mxzy3-guide-full-<version>-win-x64.zip
      release-lite/mxzy3-parser-<version>-win-x64.zip

只放 win-unpacked 里的原生文件；排除 electron-builder 复制出的 mxzy3-desktop.exe
（真正的主程序是 productName 命名的那个 exe）。
"""
from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

FLAVORS = {
    'full': ('release-full', 'mxzy3-guide-full'),
    'lite': ('release-lite', 'mxzy3-parser'),
}
EXCLUDE = {'mxzy3-desktop.exe'}


def main() -> int:
    if len(sys.argv) != 2 or sys.argv[1] not in FLAVORS:
        print('用法：python scripts/pack_zip.py <full|lite>', file=sys.stderr)
        return 2

    flavor = sys.argv[1]
    out_dir_name, prefix = FLAVORS[flavor]
    version = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']
    out_dir = ROOT / out_dir_name
    unpacked = out_dir / 'win-unpacked'
    if not unpacked.is_dir():
        print(f'找不到 {unpacked}，请先打包 {flavor} 版本', file=sys.stderr)
        return 1

    zip_path = out_dir / f'{prefix}-{version}-win-x64.zip'
    files = sorted(
        p for p in unpacked.rglob('*')
        if p.is_file() and p.name.lower() not in EXCLUDE
    )
    with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for file in files:
            zf.write(file, file.relative_to(unpacked).as_posix())

    print(f'已生成 {zip_path.relative_to(ROOT)} ({zip_path.stat().st_size} bytes, {len(files)} files)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
