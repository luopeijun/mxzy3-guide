#!/usr/bin/env python3
"""把当前版本的桌面版发布到 GitHub Release（只做 Release 段）。

前置步骤仍由人手动完成：改版本号、打包、打 annotated tag（中文要点）、push main + tag。
本脚本不 bump 版本、不打包、不 push、不删改远端资产，只做：

  读版本 → 校验 tag / 四个资产 → 创建 release → 上传资产 → 回读核验

发布四个资产：完整版与解析版各一份 setup.exe + 免安装 zip。
Release 正文直接取 annotated tag 的 message（中文要点真源），脚本不自拟文案。
token 走 `git credential fill`，不落盘、不打印。全程幂等：release / 资产已存在就跳过。

用法：
  python scripts/release.py --dry-run   # 只校验前置条件并打印计划，不碰远端
  python scripts/release.py             # 正式发布
  python scripts/release.py --tag v1.18.0
  python scripts/release.py --promote --body-file release-body.txt  # 转正旧 release
  python scripts/release.py --draft --tag v1.18.0-ci-1              # 草稿（CI 验证用）

CI（GitHub Actions）通过 GITHUB_TOKEN 环境变量取 token，无需本机凭据管理器；
草稿模式放宽 tag 校验，允许用 workflow_dispatch 生成的临时 tag。
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
REPO = 'luopeijun/mxzy3-guide'
API = 'https://api.github.com'
UPLOADS = 'https://uploads.github.com'
USER_AGENT = 'mxzy3-release-script'


class ReleaseError(RuntimeError):
    pass


def git(*args: str) -> str:
    proc = subprocess.run(
        ['git', *args], cwd=ROOT, check=False, capture_output=True, text=True,
    )
    if proc.returncode != 0:
        raise ReleaseError(f'git {" ".join(args)} 失败：{proc.stderr.strip()[:200]}')
    return proc.stdout.strip()


def git_ok(*args: str) -> bool:
    proc = subprocess.run(['git', *args], cwd=ROOT, check=False, capture_output=True, text=True)
    return proc.returncode == 0


def current_version() -> str:
    data = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
    return data['version']


def credential_token() -> str:
    # CI 环境（GitHub Actions）用自定义变量名，避免与系统保留的 GITHUB_TOKEN 冲突
    env_token = os.environ.get('RELEASE_TOKEN', '').strip()
    if env_token:
        return env_token
    proc = subprocess.run(
        ['git', 'credential', 'fill'],
        input='protocol=https\nhost=github.com\n\n',
        cwd=ROOT, capture_output=True, text=True,
    )
    if proc.returncode != 0:
        raise ReleaseError('git credential fill 失败')
    cred: dict[str, str] = {}
    for line in proc.stdout.splitlines():
        if '=' in line:
            key, value = line.split('=', 1)
            cred[key.strip()] = value.strip()
    token = cred.get('password') or cred.get('token')
    if not token:
        raise ReleaseError('git credential fill 未返回 token，请检查凭据管理器')
    return token


def api(url: str, token: str, *, payload=None, content_type='application/json',
        method=None, timeout=600):
    headers = {
        'Accept': 'application/vnd.github+json',
        'Authorization': f'Bearer {token}',
        'User-Agent': USER_AGENT,
        'X-GitHub-Api-Version': '2022-11-28',
    }
    body = None
    if payload is not None:
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode('utf-8')
        headers['Content-Type'] = content_type
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode('utf-8')
            return resp.status, json.loads(raw) if raw.strip() else None
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode('utf-8', 'replace')[:400]
        raise ReleaseError(f'GitHub API {exc.code} {exc.reason}: {detail}') from None


def find_release(tag: str, token: str):
    url = f'{API}/repos/{REPO}/releases/tags/{tag}'
    try:
        _status, data = api(url, token, timeout=60)
        return data
    except ReleaseError as exc:
        if '404' in str(exc):
            return None
        raise


def promote_release(release_id: int, token: str, body: str) -> None:
    """把已有 release 转正：关掉 prerelease，替换正文。"""
    api(
        f'{API}/repos/{REPO}/releases/{release_id}',
        token,
        payload={'prerelease': False, 'body': body},
        method='PATCH',
    )


def delete_asset(asset_id: int, token: str) -> None:
    api(f'{API}/repos/{REPO}/releases/assets/{asset_id}', token, method='DELETE')


def upload_asset(release_id: int, token: str, path: Path, content_type: str, *, retries: int = 5):
    """大文件上传偶发被重置，带退避重试。"""
    url = f'{UPLOADS}/repos/{REPO}/releases/{release_id}/assets?name={path.name}'
    data = path.read_bytes()
    last_exc = None
    for attempt in range(1, retries + 1):
        try:
            _status, asset = api(
                url, token, payload=data,
                content_type=content_type, method='POST', timeout=600,
            )
            return asset
        except (ReleaseError, urllib.error.URLError, ConnectionError) as exc:
            last_exc = exc
            if '422' in str(exc):
                raise  # 重名等，重试无意义
            print(f'  上传失败（第 {attempt}/{retries} 次）：{str(exc)[:120]}')
            if attempt < retries:
                time.sleep(3 * attempt)
    raise last_exc


def main() -> int:
    parser = argparse.ArgumentParser(description='发布桌面版到 GitHub Release')
    parser.add_argument('--dry-run', action='store_true', help='只校验并打印计划，不碰远端')
    parser.add_argument('--tag', default=None, help='默认取 package.json 版本对应的 v 标签')
    parser.add_argument('--promote', action='store_true', help='把已有 release 转正：关 prerelease + 替换正文 + 删非本次资产')
    parser.add_argument('--body', default=None, help='转正时替换正文；不传则用 tag message')
    parser.add_argument('--body-file', default=None, help='转正时从 UTF-8 文件读取正文（优先于 --body）')
    parser.add_argument('--draft', action='store_true', help='创建草稿 Release（CI 验证用，不对外可见）')
    args = parser.parse_args()

    if args.draft and args.promote:
        raise ReleaseError('--draft 与 --promote 不能同时使用')
    version = current_version()
    tag = args.tag or f'v{version}'

    # 四个资产：完整版 / 解析版各一份 setup.exe + 免安装 zip。
    assets = [
        (ROOT / 'release-full' / f'mxzy3-guide-full-{version}-setup.exe', 'application/octet-stream'),
        (ROOT / 'release-full' / f'mxzy3-guide-full-{version}-win-x64.zip', 'application/zip'),
        (ROOT / 'release-lite' / f'mxzy3-parser-{version}-setup.exe', 'application/octet-stream'),
        (ROOT / 'release-lite' / f'mxzy3-parser-{version}-win-x64.zip', 'application/zip'),
    ]

    # 前置校验：tag 必须存在且是 annotated（正文真源），四个资产必须在本地。
    # 草稿模式（CI 验证）放宽：tag 可以不存在、正文用 --body 或固定占位。
    tag_exists = git_ok('rev-parse', '-q', '--verify', f'refs/tags/{tag}')
    if not args.draft:
        if not tag_exists:
            raise ReleaseError(f'找不到 tag {tag}，请先打 annotated tag')
        if git('cat-file', '-t', f'refs/tags/{tag}') != 'tag':
            raise ReleaseError(f'{tag} 不是 annotated tag，请重新打标（release 正文取自 tag message）')
        if not git('ls-remote', '--tags', 'origin', f'refs/tags/{tag}'):
            raise ReleaseError(f'远端还没有 {tag}，请先 git push origin {tag}')
    tag_body = git('for-each-ref', f'refs/tags/{tag}', '--format=%(contents)') if tag_exists else ''

    # 转正时正文可由 --body / --body-file 覆盖（old tag message 描述的是旧功能）；
    # 正常发布仍以 tag message 为真源，脚本不自拟文案。
    if args.body_file:
        body = (ROOT / args.body_file).read_text(encoding='utf-8').strip()
        if not body:
            raise ReleaseError(f'正文文件 {args.body_file} 为空')
        body_source = args.body_file
    else:
        body = args.body if args.body is not None else tag_body
        body_source = '--body 参数' if args.body is not None else f'{tag} 的 annotated tag message'
    if not body.strip():
        body = 'CI 打包验证用草稿，非对外发布。'
        body_source = '内置占位文案'

    print(f'版本     {version}')
    print(f'标签     {tag}')
    if args.draft:
        print('模式     草稿 Release（CI 验证用）')
    if args.promote:
        print('模式     转正（关闭 prerelease + 替换正文 + 删除非本次资产）')
    print('资产：')
    for path, _content_type in assets:
        print(f'  {path.relative_to(ROOT)} ({path.stat().st_size} bytes)')
    print(f'正文来源 {body_source}')
    print('正文预览：')
    for line in body.splitlines()[:6]:
        print(f'  {line}')
    if args.dry_run:
        print('--dry-run：仅校验，不访问 GitHub 写接口')
        return 0

    token = credential_token()
    release = find_release(tag, token)
    if args.promote and release is None:
        raise ReleaseError(f'{tag} 的 Release 不存在，转正模式要求 release 已存在')
    if release is None:
        _status, release = api(
            f'{API}/repos/{REPO}/releases',
            {
                'tag_name': tag,
                'name': tag,
                'body': body,
                'draft': args.draft,
                'prerelease': not args.draft,
            },
            method='POST',
        )
        print(f'已创建 {"草稿 " if args.draft else ""}Release {release["html_url"]}')
    else:
        print(f'复用已有 Release {release["html_url"]}')

    remote_assets = {asset['name']: asset for asset in release.get('assets', [])}
    keep_names = {path.name for path, _ in assets}
    for path, content_type in assets:
        existing = remote_assets.get(path.name)
        if existing:
            print(f'资产已存在，跳过上传：{path.name} ({existing["size"]} bytes)')
            if existing['size'] != path.stat().st_size:
                print(f'警告：本地 {path.name} 与远端资产大小不一致；脚本不覆盖，如需替换请手动删资产后重跑')
        else:
            print(f'上传 {path.name} …')
            asset = upload_asset(release['id'], token, path, content_type)
            print(f'已上传 {asset["name"]} ({asset["size"]} bytes)')

    if args.promote:
        for name, asset in remote_assets.items():
            if name not in keep_names:
                print(f'删除非本次资产 {name} …')
                delete_asset(asset['id'], token)
                print(f'已删除 {name}')
        print(f'转正 Release：关闭 prerelease + 替换正文 …')
        promote_release(release['id'], token, body)
        print('已转正')

    # 回读核验
    _status, final = api(f'{API}/repos/{REPO}/releases/tags/{tag}', token, timeout=60)
    print('核验：')
    print(f'  tag={final["tag_name"]} name={final["name"]} prerelease={final["prerelease"]}')
    print(f'  assets={[(a["name"], a["size"], a["state"]) for a in final["assets"]]}')
    print(f'  {final["html_url"]}')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except ReleaseError as exc:
        print(f'错误：{exc}', file=sys.stderr)
        sys.exit(1)
