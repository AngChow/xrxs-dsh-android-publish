#!/usr/bin/env python3
"""
Android 应用打包 + 多渠道上传提审一条龙

支持渠道:
  - yyb    腾讯应用宝
  - xiaomi 小米应用商店
  - huawei 华为应用市场
  - oppo   OPPO 应用市场
  - vivo   vivo 应用市场
  - all    所有已配置凭据的渠道（默认）

流程:
  0. 预检查: 签名配置 + 版本号 (调用 pre_check.py)
  1. ./gradlew clean assembleRelease  (打正式包)
  1.5. 上传符号表到 Bugly (非阻塞)
  1.6. 360 加固 + 自动重签名 (可选，配置 JIAGU_* 凭据后执行)
  2. 定位待提交 APK（加固后产物，未加固则用 app-arm64-v8a-release.apk）
     2.5 外部加固包模式 (--hardened-apk): 对齐 + 正式签名 + V2 校验 + Walle 分包
  3. 按指定渠道依次上传 + 提审
  4. 全部成功后 Git 打 tag (合并到 master + 创建版本 tag)

安全锁（必须同时满足）:
  1. 命令行带 --i-know-this-submits-to-production
  2. 环境变量 PUBLISH_CONFIRM_SUBMIT=YES（或对应渠道的 YYB_CONFIRM_SUBMIT / MI_CONFIRM_SUBMIT）
  build_and_submit.py 会在 --confirm 时自动为各渠道子进程设置对应环境变量，
  所以只需设 PUBLISH_CONFIRM_SUBMIT=YES 即可。

用法:
  # 打包 + 全渠道提审
  PUBLISH_CONFIRM_SUBMIT=YES python3 build_and_submit.py \
      --i-know-this-submits-to-production \
      --update-desc "修复已知问题" \
      /Users/Ang/workspace/mobile-android

  # 仅应用宝
  PUBLISH_CONFIRM_SUBMIT=YES python3 build_and_submit.py \
      --store yyb --i-know-this-submits-to-production \
      /Users/Ang/workspace/mobile-android

  # 仅打包 + 上传，不提审
  python3 build_and_submit.py --dry-run /Users/Ang/workspace/mobile-android

  # 跳过打包，直接用已有 APK
  PUBLISH_CONFIRM_SUBMIT=YES python3 build_and_submit.py \
      --skip-build --store xiaomi --i-know-this-submits-to-production \
      /Users/Ang/workspace/mobile-android

  # 使用外部 360 加固包: 对齐 + 正式签名 + Walle 渠道包 + 提审
  PUBLISH_CONFIRM_SUBMIT=YES python3 build_and_submit.py \
      --hardened-apk /path/to/app-release.encrypted.apk \
      --i-know-this-submits-to-production \
      --update-desc "修复已知问题" \
      /Users/Ang/workspace/mobile-android

  # 定时上架（北京时间 YYYY-MM-DD HH:MM:SS）
  PUBLISH_CONFIRM_SUBMIT=YES python3 build_and_submit.py \
      --i-know-this-submits-to-production \
      --online-time "2026-07-20 10:00:00" \
      --update-desc "修复已知问题" \
      /Users/Ang/workspace/mobile-android

退出码:
  0 = 全部成功
  1 = 至少一个渠道失败
  2 = 参数错误
"""

import sys
import os
import re
import time
import argparse
import glob
import json
import subprocess
from datetime import datetime, timezone, timedelta
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _yyb_common import log, load_env  # noqa: E402

# 64 位 APK 固定文件名和相对路径
APK_NAME = "app-arm64-v8a-release.apk"
APK_OUTPUT_DIR = "app/build/outputs/apk/release"
# 360 加固产物输出目录（相对项目根目录）
JIAGU_OUTPUT_DIR = "app/build/outputs/apk/release-jiagu"
# 外部加固包处理产物目录（相对项目根目录）
PROTECTED_RESIGNER_OUTPUT_DIR = "app/build/outputs/apk/release-protected-resigner"

BUILD_TIMEOUT = 1800  # 30 分钟

ALL_STORES = ["yyb", "xiaomi", "huawei", "oppo", "vivo"]

# Walle 渠道名 -> 商店标识
STORE_CHANNEL = {
    "yyb": "channel_tencent",
    "xiaomi": "channel_xiaomi",
    "huawei": "channel_huawei",
    "oppo": "channel_oppo",
    "vivo": "channel_vivo",
}

# 北京时区
BJ_TZ = timezone(timedelta(hours=8))


def parse_online_time(time_str):
    """将 'YYYY-MM-DD HH:MM:SS' (北京时间) 转换为各渠道所需格式

    返回 dict:
      seconds:  秒级 Unix 时间戳 (应用宝 deploy_time)
      ms:       毫秒级 Unix 时间戳 (小米 onlineTime)
      datetime: 原始字符串 'YYYY-MM-DD HH:MM:SS' (OPPO sche_online_time / vivo scheOnlineTime)
    """
    dt = datetime.strptime(time_str, "%Y-%m-%d %H:%M:%S")
    dt_bj = dt.replace(tzinfo=BJ_TZ)
    return {
        "seconds": int(dt_bj.timestamp()),
        "ms": int(dt_bj.timestamp() * 1000),
        "datetime": time_str,
    }


def run_build(project_root):
    """运行 ./gradlew assembleRelease（不 clean，避免清掉待用的 mapping）"""
    gradlew = os.path.join(project_root, "gradlew")
    if not os.path.isfile(gradlew):
        log(f"未找到 gradlew: {gradlew}", "ERROR")
        sys.exit(1)

    log("开始打包: ./gradlew assembleRelease", "STEP")
    log(f"项目目录: {project_root}", "INFO")
    start = time.time()

    result = subprocess.run(
        [gradlew, "assembleRelease"],
        cwd=project_root,
        timeout=BUILD_TIMEOUT,
    )

    elapsed = time.time() - start
    if result.returncode != 0:
        log(f"打包失败 (exit code {result.returncode})，耗时 {elapsed:.0f}s", "ERROR")
        sys.exit(1)

    log(f"打包成功，耗时 {elapsed:.0f}s", "OK")


def upload_bugly_symbol(project_root, mapping_path=None):
    """上传符号表到 Bugly；mapping_path 指定构建记录里的 mapping"""
    cmd = [sys.executable, str(SCRIPT_DIR / "upload_bugly_symbol.py"), project_root]
    if mapping_path:
        cmd.extend(["--mapping", mapping_path])
    log("调用 upload_bugly_symbol.py...", "STEP")
    result = subprocess.run(cmd, cwd=project_root)
    if result.returncode != 0:
        log("Bugly 符号表上传失败，继续后续流程（非阻塞）", "WARN")
    return result.returncode


def run_protected_resigner(project_root, hardened_apk, args):
    """处理外部 360 加固包，返回 manifest dict"""
    output_dir = os.path.join(project_root, PROTECTED_RESIGNER_OUTPUT_DIR)
    cmd = [sys.executable, str(SCRIPT_DIR / "resign_protected_apk.py"),
           project_root, hardened_apk, output_dir]
    if args.no_channel:
        cmd.append("--no-channel")
    else:
        cmd.extend(["--channel-file", args.channel_file])

    log("调用 resign_protected_apk.py 处理外部加固包...", "STEP")
    result = subprocess.run(cmd, cwd=project_root)
    if result.returncode != 0:
        log("外部加固包处理失败，停止发布流程", "ERROR")
        sys.exit(1)

    manifest_path = os.path.join(output_dir, "manifest.json")
    try:
        with open(manifest_path, encoding="utf-8") as f:
            manifest = json.load(f)
        if not manifest.get("base_apk"):
            raise ValueError("manifest 中缺少 base_apk")
    except (OSError, ValueError, json.JSONDecodeError) as e:
        log("读取外部加固包处理结果失败: {} ({})".format(manifest_path, e), "ERROR")
        sys.exit(1)
    return manifest


def get_submit_apk(manifest, store, no_channel):
    """按商店选择 Walle 渠道包；无渠道模式使用基础签名包"""
    base_apk = manifest["base_apk"]
    if no_channel or not manifest.get("channels"):
        return base_apk

    channel = STORE_CHANNEL.get(store)
    if not channel:
        log("商店 {} 没有对应的 Walle 渠道映射".format(store), "ERROR")
        sys.exit(1)
    apk_path = manifest["channels"].get(channel)
    if not apk_path or not os.path.isfile(apk_path):
        log("缺少 {} 渠道包: {}".format(store, channel), "ERROR")
        sys.exit(1)
    return apk_path


def find_apk(project_root):
    """定位 app-arm64-v8a-release.apk"""
    apk_path = os.path.join(project_root, APK_OUTPUT_DIR, APK_NAME)
    if not os.path.isfile(apk_path):
        log(f"未找到 APK: {apk_path}", "ERROR")
        out_dir = os.path.join(project_root, APK_OUTPUT_DIR)
        if os.path.isdir(out_dir):
            apks = [f for f in os.listdir(out_dir) if f.endswith(".apk")]
            if apks:
                log(f"目录下找到的 APK: {', '.join(apks)}", "INFO")
        sys.exit(1)

    size_mb = os.path.getsize(apk_path) / 1024 / 1024
    log(f"找到 APK: {apk_path} ({size_mb:.1f} MB)", "OK")
    return apk_path


def check_store_configured(store, project_root):
    """检查某渠道的凭据是否已配置"""
    load_env(project_root)
    if store == "yyb":
        return bool(os.environ.get("YYB_USER_ID") and os.environ.get("YYB_ACCESS_SECRET"))
    elif store == "xiaomi":
        return bool(os.environ.get("MI_USER_NAME") and os.environ.get("MI_PRIVATE_KEY"))
    elif store == "huawei":
        return bool(os.environ.get("HW_CLIENT_ID") and os.environ.get("HW_CLIENT_SECRET"))
    elif store == "oppo":
        return bool(os.environ.get("OPPO_CLIENT_ID") and os.environ.get("OPPO_CLIENT_SECRET"))
    elif store == "vivo":
        return bool(os.environ.get("VIVO_ACCESS_KEY") and os.environ.get("VIVO_ACCESS_SECRET"))
    return False


def make_child_env(confirm):
    """构建子进程环境变量，设置安全锁"""
    env = dict(os.environ)
    if confirm:
        env["YYB_CONFIRM_SUBMIT"] = "YES"
        env["MI_CONFIRM_SUBMIT"] = "YES"
        env["HW_CONFIRM_SUBMIT"] = "YES"
        env["OPPO_CONFIRM_SUBMIT"] = "YES"
        env["VIVO_CONFIRM_SUBMIT"] = "YES"
    return env


def submit_yyb(apk_path, project_root, args, env):
    """委托 submit_apk.py 上传提审到应用宝"""
    cmd = [sys.executable, str(SCRIPT_DIR / "submit_apk.py"), "--apk64", apk_path]
    if args.confirm:
        cmd.append("--i-know-this-submits-to-production")
    if args.dry_run:
        cmd.append("--dry-run")
    if args.update_desc:
        cmd.extend(["--feature", args.update_desc])
    if hasattr(args, "_online_time"):
        cmd.extend(["--deploy-type", "2", "--deploy-time", str(args._online_time["seconds"])])
    cmd.extend(["--project-root", project_root])

    log("调用 submit_apk.py (应用宝)...", "STEP")
    result = subprocess.run(cmd, cwd=project_root, env=env)
    return result.returncode


def submit_xiaomi(apk_path, project_root, args, env):
    """委托 mi_submit.py 上传提审到小米"""
    cmd = [sys.executable, str(SCRIPT_DIR / "mi_submit.py"),
           "--apk", apk_path, "--update-desc", args.update_desc]
    if args.confirm:
        cmd.append("--i-know-this-submits-to-production")
    if args.icon_path:
        cmd.extend(["--icon", args.icon_path])
    if args.privacy_url:
        cmd.extend(["--privacy-url", args.privacy_url])
    if hasattr(args, "_online_time"):
        cmd.extend(["--online-time", str(args._online_time["ms"])])
    cmd.extend(["--project-root", project_root])

    log("调用 mi_submit.py (小米)...", "STEP")
    result = subprocess.run(cmd, cwd=project_root, env=env)
    return result.returncode


def submit_huawei(apk_path, project_root, args, env):
    """委托 hw_submit.py 上传提审到华为"""
    cmd = [sys.executable, str(SCRIPT_DIR / "hw_submit.py"),
           "--apk", apk_path]
    if args.confirm:
        cmd.append("--i-know-this-submits-to-production")
    if args.update_desc:
        cmd.extend(["--update-desc", args.update_desc])
    if args.remark:
        cmd.extend(["--remark", args.remark])
    cmd.extend(["--project-root", project_root])

    log("调用 hw_submit.py (华为)...", "STEP")
    result = subprocess.run(cmd, cwd=project_root, env=env)
    return result.returncode


def submit_oppo(apk_path, project_root, args, env):
    """委托 oppo_submit.py 上传提审到 OPPO"""
    cmd = [sys.executable, str(SCRIPT_DIR / "oppo_submit.py"),
           "--apk", apk_path,
           "--update-desc", args.update_desc]
    if args.confirm:
        cmd.append("--i-know-this-submits-to-production")
    if hasattr(args, "_online_time"):
        cmd.extend(["--online-type", "2", "--sche-online-time", args._online_time["datetime"]])
    cmd.extend(["--project-root", project_root])

    log("调用 oppo_submit.py (OPPO)...", "STEP")
    result = subprocess.run(cmd, cwd=project_root, env=env)
    return result.returncode


def submit_vivo(apk_path, project_root, args, env):
    """委托 vivo_submit.py 上传提审到 vivo"""
    cmd = [sys.executable, str(SCRIPT_DIR / "vivo_submit.py"),
           "--apk", apk_path,
           "--update-desc", args.update_desc]
    if args.confirm:
        cmd.append("--i-know-this-submits-to-production")
    if hasattr(args, "_online_time"):
        cmd.extend(["--online-type", "2", "--sche-online-time", args._online_time["datetime"]])
    cmd.extend(["--project-root", project_root])

    log("调用 vivo_submit.py (vivo)...", "STEP")
    result = subprocess.run(cmd, cwd=project_root, env=env)
    return result.returncode



# ---------------------------------------------------------------------------
# 两段式发布：构建记录 (manifest)
# ---------------------------------------------------------------------------

MANIFEST_REL_PATH = "build/xrxs-publish/manifest.json"
MAPPING_REL_PATH = "app/build/outputs/mapping/release/mapping.txt"
APK_FILES = {
    "arm64-v8a": "app-arm64-v8a-release.apk",
    "armeabi-v7a": "app-armeabi-v7a-release.apk",
}


def sha256_file(path):
    """流式计算文件 SHA256"""
    import hashlib
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_app_version(project_root):
    gp = os.path.join(project_root, "gradle.properties")
    with open(gp) as f:
        m = re.search(r"APP_VERSION\s*=\s*(.+)", f.read())
    if not m:
        log("未找到 APP_VERSION in gradle.properties", "ERROR")
        sys.exit(1)
    return m.group(1).strip()


def read_version_code(project_root):
    bg = os.path.join(project_root, "app/build.gradle")
    with open(bg) as f:
        m = re.search(r"versionCode\s+(\d+)", f.read())
    if not m:
        log("未找到 versionCode in app/build.gradle", "ERROR")
        sys.exit(1)
    return int(m.group(1))


def git_output(project_root, *args):
    try:
        result = subprocess.run(["git", "-C", project_root, *args],
                                capture_output=True, text=True, timeout=60)
        return result.stdout.strip() if result.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def write_build_manifest(project_root):
    """打包后记录产物、mapping 与版本信息，供第二步校验。"""
    version_name = read_app_version(project_root)
    version_code = read_version_code(project_root)

    apks = []
    for abi, name in APK_FILES.items():
        apk_path = os.path.join(project_root, APK_OUTPUT_DIR, name)
        if not os.path.isfile(apk_path):
            log(f"未找到 {abi} APK: {apk_path}", "ERROR")
            sys.exit(1)
        size = os.path.getsize(apk_path)
        apks.append({
            "abi": abi,
            "path": apk_path,
            "size": size,
            "sha256": sha256_file(apk_path),
        })
        log(f"{abi} APK: {apk_path} ({size / 1024 / 1024:.1f} MB)", "OK")

    mapping_path = os.path.join(project_root, MAPPING_REL_PATH)
    mapping = None
    if os.path.isfile(mapping_path):
        mapping = {
            "path": mapping_path,
            "size": os.path.getsize(mapping_path),
            "sha256": sha256_file(mapping_path),
        }
        log(f"mapping.txt: {mapping_path}", "OK")
    else:
        log(f"mapping.txt 不存在: {mapping_path}（release 混淆未开启？）", "WARN")

    manifest = {
        "schema": 1,
        "builtAt": datetime.now(BJ_TZ).isoformat(timespec="seconds"),
        "projectRoot": project_root,
        "versionName": version_name,
        "versionCode": version_code,
        "gitBranch": git_output(project_root, "branch", "--show-current"),
        "gitCommit": git_output(project_root, "rev-parse", "HEAD"),
        "apks": apks,
        "mapping": mapping,
    }

    manifest_path = os.path.join(project_root, MANIFEST_REL_PATH)
    os.makedirs(os.path.dirname(manifest_path), exist_ok=True)
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    log("构建记录: " + manifest_path, "OK")
    return manifest, manifest_path


def load_build_manifest(path):
    if not os.path.isfile(path):
        log("构建记录不存在: " + path, "ERROR")
        log("请先跑 mode=packageOnly 打包，再去 360 加固保网页端加固", "ERROR")
        sys.exit(1)
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        log(f"构建记录读取失败: {path} ({e})", "ERROR")
        sys.exit(1)


def verify_against_manifest(project_root, manifest):
    """确认加固包来自这次构建：版本号未变、mapping 与构建产物未变。"""
    version_name = read_app_version(project_root)
    version_code = read_version_code(project_root)
    if manifest.get("versionName") != version_name or manifest.get("versionCode") != version_code:
        log(
            "版本号与构建记录不一致: 记录 {} ({}) / 当前 {} ({})".format(
                manifest.get("versionName"), manifest.get("versionCode"), version_name, version_code),
            "ERROR",
        )
        log("打包后版本号被改过，请重新打包再加固", "ERROR")
        sys.exit(1)

    for apk in manifest.get("apks", []):
        path = apk.get("path", "")
        if not os.path.isfile(path):
            log(f"构建产物已不存在: {path}", "ERROR")
            log("请重新执行 mode=packageOnly", "ERROR")
            sys.exit(1)
        if sha256_file(path) != apk.get("sha256"):
            log(f"构建产物被修改过: {path}", "ERROR")
            log("请重新执行 mode=packageOnly", "ERROR")
            sys.exit(1)

    mapping = manifest.get("mapping")
    if mapping:
        path = mapping.get("path", "")
        if not os.path.isfile(path):
            log(f"mapping 文件不存在: {path}", "ERROR")
            sys.exit(1)
        if sha256_file(path) != mapping.get("sha256"):
            log("mapping 文件与构建记录不一致，符号表会对应错版本", "ERROR")
            log("请重新执行 mode=packageOnly", "ERROR")
            sys.exit(1)
    return manifest.get("mapping", {}) or {}


def main():
    parser = argparse.ArgumentParser(
        description="Android 应用打包 + 多渠道上传提审一条龙",
        add_help=False,
    )
    parser.add_argument("--store", dest="store", action="append", default=[],
                        choices=["yyb", "xiaomi", "huawei", "oppo", "vivo", "all"],
                        help="目标渠道(可重复): yyb=应用宝, xiaomi=小米, huawei=华为, oppo=OPPO, vivo=vivo; all=全部已配置渠道(默认)")
    parser.add_argument("--i-know-this-submits-to-production",
                        dest="confirm", action="store_true",
                        help="确认提审（安全锁）")
    parser.add_argument("--dry-run", dest="dry_run", action="store_true",
                        help="仅打包 + 上传，不提审")
    parser.add_argument("--update-desc", dest="update_desc",
                        default="修复已知问题，优化用户体验。",
                        help="更新文案（默认: 修复已知问题，优化用户体验。）")
    parser.add_argument("--remark", dest="remark", default="",
                        help="华为提审备注（10-300 字符）")
    parser.add_argument("--icon", dest="icon_path", default=None,
                        help="图标路径（仅小米需要时传）")
    parser.add_argument("--privacy-url", dest="privacy_url", default=None,
                        help="隐私政策 URL（仅小米需要时传）")
    parser.add_argument("--skip-build", dest="skip_build", action="store_true",
                        help="跳过打包，直接上传已有 APK")
    parser.add_argument("--hardened-apk", dest="hardened_apk", default=None,
                        help="外部 360 加固 APK 路径；处理后提交，不重新打包")
    parser.add_argument("--no-channel", dest="no_channel", action="store_true",
                        help="外部加固包不写 Walle 渠道信息，所有渠道共用基础签名包")
    parser.add_argument("--channel-file", dest="channel_file", default=None,
                        help="Walle 渠道定义文件，默认使用 skill 内置 channel 文件")
    parser.add_argument("--skip-check", dest="skip_check", action="store_true",
                        help="跳过预检查（签名配置 + 版本号）")
    parser.add_argument("--skip-bugly", dest="skip_bugly", action="store_true",
                        help="跳过 Bugly 符号表上传")
    parser.add_argument("--phase", dest="phase", choices=["build", "distribute"], default="distribute",
                        help="build = 仅打包并写构建记录；distribute = 用人工加固后的 APK 分发提审")
    parser.add_argument("--manifest", dest="manifest", default=None,
                        help="构建记录路径（默认 <project>/build/xrxs-publish/manifest.json）")
    parser.add_argument("--no-git-merge", dest="no_git_merge", action="store_true",
                        help="打 tag 前不合并主分支，只打 tag")
    parser.add_argument("--skip-git", dest="skip_git", action="store_true",
                        help="跳过 Git 打 tag")
    parser.add_argument("--online-time", dest="online_time", default=None,
                        help="定时上架时间 (格式: YYYY-MM-DD HH:MM:SS, 北京时间). "
                             "设置后所有支持渠道将定时上架; 华为不支持需手动设置")
    parser.add_argument("--help", "-h", action="store_true")
    parser.add_argument("project_root", nargs="?", default=".",
                        help="Android 项目根目录（默认当前目录）")
    args = parser.parse_args()

    if args.hardened_apk:
        args.hardened_apk = os.path.abspath(args.hardened_apk)
        if not os.path.isfile(args.hardened_apk):
            log("外部加固 APK 不存在: " + args.hardened_apk, "ERROR")
            sys.exit(2)

    if not args.channel_file:
        args.channel_file = str(
            SCRIPT_DIR.parent / "vendor" / "protected-apk-resigner" / "channel"
        )

    if args.help:
        print(__doc__)
        sys.exit(0)

    # 解析定时上架时间，转换为各渠道所需格式
    if args.online_time:
        try:
            args._online_time = parse_online_time(args.online_time)
            log(f"定时上架时间: {args.online_time} "
                f"(应用宝: {args._online_time['seconds']}, "
                f"小米: {args._online_time['ms']})", "WARN")
        except ValueError:
            log(f"--online-time 格式错误，请使用 YYYY-MM-DD HH:MM:SS 格式", "ERROR")
            sys.exit(2)
        # 华为不支持 API 定时上架
        requested_stores_early = args.store or ["all"]
        if "huawei" in requested_stores_early or "all" in requested_stores_early:
            log("华为应用市场不支持 API 定时上架，需在 AGC 控制台手动设置", "WARN")

    project_root = os.path.abspath(args.project_root)

    # 预检查（签名配置 + 版本号）；两段都会跑，除非显式跳过
    if not args.skip_check:
        print()
        log("[0/5] 预检查", "STEP")
        check_result = subprocess.run(
            [sys.executable, str(SCRIPT_DIR / "pre_check.py"), project_root],
            cwd=project_root,
        )
        if check_result.returncode != 0:
            log("预检查未通过，停止发布流程", "ERROR")
            sys.exit(1)
    else:
        log("跳过预检查 (--skip-check)", "WARN")

    # ---------------------------------------------------------------
    # 阶段一：仅打包，产出交给人工去 360 加固保网页端加固
    # ---------------------------------------------------------------
    if args.phase == "build":
        print()
        log("[1/2] 打包 Release APK", "STEP")
        run_build(project_root)
        print()
        log("[2/2] 记录构建信息", "STEP")
        manifest, manifest_path = write_build_manifest(project_root)
        payload = {
            "phase": "build",
            "exitCode": 0,
            "versionName": manifest["versionName"],
            "versionCode": manifest["versionCode"],
            "manifestPath": manifest_path,
            "apks": manifest["apks"],
            "mapping": manifest.get("mapping"),
        }
        print("@@ANDROID_PUBLISH_RESULT@@ " + json.dumps(payload, ensure_ascii=False))
        sys.exit(0)

    # ---------------------------------------------------------------
    # 阶段二：校验人工加固包 -> 符号表 -> 重签名分渠道 -> 提审 -> 合并/tag
    # ---------------------------------------------------------------
    if not args.hardened_apk:
        log("distribute 阶段必须提供 --hardened-apk（360 加固保网页端下载的 APK）", "ERROR")
        sys.exit(2)

    manifest_path = args.manifest or os.path.join(project_root, MANIFEST_REL_PATH)
    log("[1/5] 校验加固包与构建记录", "STEP")
    manifest = load_build_manifest(manifest_path)
    mapping = verify_against_manifest(project_root, manifest)
    log("加固包: " + args.hardened_apk, "OK")
    log("构建记录: {} ({}) {}".format(
        manifest.get("versionName"), manifest.get("versionCode"), manifest.get("gitCommit", "")[:8]), "INFO")

    # 确定目标渠道
    requested_stores = args.store or ["all"]
    if "all" in requested_stores and len(requested_stores) != 1:
        log("--store all 不能与具名渠道同时使用", "ERROR")
        sys.exit(2)
    if requested_stores == ["all"]:
        stores = [s for s in ALL_STORES if check_store_configured(s, project_root)]
        if not stores:
            log("未找到任何已配置凭据的渠道，请检查凭据配置（插件模式下来自 DSH 凭据库）", "ERROR")
            sys.exit(2)
    else:
        stores = requested_stores

    print()
    print("=" * 55)
    print(f"  Android 分发提审 - 人工加固包")
    print(f"  目标渠道: {', '.join(stores)}")
    print("=" * 55)

    # 上传符号表（mapping 已由构建记录锁定）
    if not args.skip_bugly:
        print()
        log("[1.5/5] 上传符号表到 Bugly", "STEP")
        upload_bugly_symbol(project_root, mapping.get("path"))

    print()
    log("[2/5] 处理外部加固包", "STEP")
    protected_manifest = run_protected_resigner(project_root, args.hardened_apk, args)
    log("外部加固包处理完成，基础包: " + protected_manifest["base_apk"], "OK")

    # 先检查所有目标商店的渠道包，避免部分渠道提交后才暴露缺包。
    if not args.no_channel:
        for store in stores:
            submit_apk = get_submit_apk(protected_manifest, store, False)
            log("{} 渠道包: {}".format(store, submit_apk), "INFO")

    # Step 3: 逐渠道上传 + 提审
    env = make_child_env(args.confirm)
    results = {}   # store_id -> exit code
    skipped = []   # dry-run 下不支持仅上传的渠道

    for i, store in enumerate(stores, 1):
        # 小米和华为的提审脚本不单独支持 dry-run，跳过
        if store in ("xiaomi", "huawei", "oppo", "vivo") and args.dry_run:
            log(f"{store}: dry-run 模式下跳过（该渠道不支持仅上传不提审）", "WARN")
            skipped.append(store)
            continue

        print()
        prefix = f"[3/5] 渠道 {i}/{len(stores)}"
        submit_apk = get_submit_apk(protected_manifest, store, args.no_channel)
        if store == "yyb":
            log(f"{prefix} 应用宝", "STEP")
            results["yyb"] = submit_yyb(submit_apk, project_root, args, env)
        elif store == "xiaomi":
            log(f"{prefix} 小米应用商店", "STEP")
            results["xiaomi"] = submit_xiaomi(submit_apk, project_root, args, env)
        elif store == "huawei":
            log(f"{prefix} 华为应用市场", "STEP")
            results["huawei"] = submit_huawei(submit_apk, project_root, args, env)
        elif store == "oppo":
            log(f"{prefix} OPPO 应用市场", "STEP")
            results["oppo"] = submit_oppo(submit_apk, project_root, args, env)
        elif store == "vivo":
            log(f"{prefix} vivo 应用市场", "STEP")
            results["vivo"] = submit_vivo(submit_apk, project_root, args, env)

    # 汇总
    print()
    print("=" * 55)
    log("提审结果汇总:", "STEP")
    all_ok = True
    display_names = {"yyb": "应用宝", "xiaomi": "小米", "huawei": "华为",
                     "oppo": "OPPO", "vivo": "vivo"}
    for store, rc in results.items():
        if rc == 0:
            log(f"  {display_names.get(store, store)}: 成功", "OK")
        else:
            log(f"  {display_names.get(store, store)}: 失败 (exit {rc})", "ERROR")
            all_ok = False

    if all_ok:
        log("全部渠道提审成功!", "OK")

        # Step 4: Git 打 tag（仅在全部成功且非 dry-run 时执行）
        git_tagged = False
        if not args.dry_run and not args.skip_git:
            print()
            log("[4/5] Git 打 tag", "STEP")
            tag_cmd = [sys.executable, str(SCRIPT_DIR / "git_tag.py"),
                       project_root, "--update-desc", args.update_desc]
            if args.no_git_merge:
                tag_cmd.append("--no-git-merge")
            tag_result = subprocess.run(tag_cmd, cwd=project_root)
            if tag_result.returncode != 0:
                log("Git 打 tag 失败（不影响已提交的提审）", "WARN")
            else:
                git_tagged = True
        elif args.skip_git:
            log("跳过 Git 打 tag (--skip-git)", "WARN")
    else:
        log("部分渠道失败，跳过 Git 打 tag", "WARN")

    exit_code = 0 if all_ok else 1
    result_payload = {
        "exitCode": exit_code,
        "phase": "distribute",
        "mode": "submit",
        "versionName": manifest.get("versionName"),
        "versionCode": manifest.get("versionCode"),
        "manifestPath": manifest_path,
        "stores": stores,
        "success": sorted(s for s, rc in results.items() if rc == 0),
        "failed": sorted(s for s, rc in results.items() if rc != 0),
        "skipped": skipped,
        "gitTagged": git_tagged if all_ok else False,
    }
    print("@@ANDROID_PUBLISH_RESULT@@ " + json.dumps(result_payload, ensure_ascii=False))
    sys.exit(exit_code)


if __name__ == "__main__":
    main()
