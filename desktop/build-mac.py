#!/usr/bin/env python3
"""Build a self-contained, locally signed Mac app and drag-to-install disk image."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import select
import shutil
import subprocess
import sys
import tempfile
from urllib.request import urlopen

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
APP_NAME = "내 작업실"
BUNDLE_ID = "kr.learntoday.personalworkspace"
HELPER_ID = "kr.learntoday.workspace.mac-control"
MIN_MACOS = "14.0"
# Upstream publishes these hashes at https://nodejs.org/dist/v22.23.5/SHASUMS256.txt
NODE_VERSION = "22.23.5"
NODE_HASHES = {
    "arm64": "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d",
    "x64": "c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422",
}

# Copy application modules reachable from the server and the independently started MCPs.
# A new file, a user's installed skill, or a private local configuration is never globbed in.
ENTRYPOINTS = ["desktop-worker.mjs", "server.mjs", "mcp.mjs", "google-mcp-server.mjs", "browser-mcp-server.mjs",
               "mac-mcp.mjs", "video-render.mjs"]
MODULE_REFERENCE = re.compile(r"""(?:from\s*|import\s*(?:\(\s*)?|new URL\(\s*)['"]\./([A-Za-z0-9_-]+\.mjs)['"]""")
PUBLIC_ASSET = re.compile(r"""\[\s*['"]/[^'"]*['"]\s*,\s*\[\s*['"]([A-Za-z0-9_.-]+\.(?:html|css|js))['"]\s*,\s*['"]text/""")
SKILLS = ["workspace-code", "workspace-document", "workspace-meeting", "workspace-spreadsheet", "workspace-video"]


def execute(*args, **kwargs):
    return subprocess.run([str(arg) for arg in args], check=True, **kwargs)


def download_node(arch):
    name = f"node-v{NODE_VERSION}-darwin-{arch}.tar.gz"
    cache = Path(tempfile.gettempdir()) / f"personal-workspace-build-{os.getuid()}"
    cache.mkdir(mode=0o700, exist_ok=True)
    if cache.is_symlink() or cache.stat().st_uid != os.getuid():
        raise RuntimeError("빌드 캐시 소유자를 확인하세요.")
    archive = cache / name

    def matches(path):
        if not path.is_file() or path.is_symlink():
            return False
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for data in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(data)
        return digest.hexdigest() == NODE_HASHES[arch]

    if not matches(archive):
        with tempfile.TemporaryDirectory(dir=cache) as temp:
            staged = Path(temp) / name
            execute("/usr/bin/curl", "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
                    "--proto-redir", "=https", "--retry", "2", "--max-time", "300", "--output", staged,
                    f"https://nodejs.org/dist/v{NODE_VERSION}/{name}")
            if not matches(staged):
                raise RuntimeError("공식 Node 배포본의 SHA-256 값이 다릅니다.")
            staged.replace(archive)
    return archive


def put_runtime(resources, arch, temp):
    archive = download_node(arch)
    prefix = archive.name.removesuffix(".tar.gz")
    members = ["bin/node", "bin/npm", "bin/npx", "lib/node_modules/npm", "LICENSE"]
    execute("/usr/bin/tar", "-xzf", archive, "-C", temp, *(f"{prefix}/{part}" for part in members))
    runtime = resources / "runtime"
    (temp / prefix).rename(runtime)
    return runtime


def copy_workspace(destination):
    def copy(name):
        source = ROOT / name
        if source.is_symlink() or source.resolve() != source or not source.is_file():
            raise RuntimeError(f"배포용 소스 파일을 확인하세요: {name}")
        target = destination / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
        return target

    pending = list(ENTRYPOINTS)
    included = set()
    while pending:
        name = pending.pop()
        if name in included:
            continue
        included.add(name)
        pending.extend(MODULE_REFERENCE.findall(copy(name).read_text(encoding="utf-8")))
    for name in ("package.json", "package-lock.json", "LICENSE", "README.md", "work-sheets.py",
                 "native/mac-control.swift", "build-plugin-bundles.py"):
        copy(name)
    assets = set(PUBLIC_ASSET.findall((destination / "server.mjs").read_text(encoding="utf-8")))
    if not {"index.html", "app.js", "style.css"} <= assets:
        raise RuntimeError("서버의 공개 화면 파일 목록을 확인하세요.")
    for name in sorted(assets):
        copy(f"public/{name}")
    for name in SKILLS:
        copy(f"skills/{name}/SKILL.md")
    builder = destination / "build-plugin-bundles.py"
    execute(sys.executable, builder, cwd=destination)
    builder.unlink()


def install_dependencies(runtime, workspace, arch):
    machine = {"arm64": "arm64", "x86_64": "x64"}[platform.machine()]
    # The production dependencies are JavaScript. A cross-build can run npm with host Node.
    node = runtime / "bin/node" if machine == arch else shutil.which("node")
    if not node:
        raise RuntimeError("다른 아키텍처로 빌드하려면 이 Mac에서 실행되는 Node가 필요합니다.")
    env = dict(os.environ, npm_config_userconfig="/dev/null", npm_config_cpu=arch,
               npm_config_os="darwin", npm_config_update_notifier="false")
    execute(node, runtime / "lib/node_modules/npm/bin/npm-cli.js", "ci", "--omit=dev",
            "--ignore-scripts", "--no-audit", "--no-fund", cwd=workspace, env=env)


def write_plist(contents, identifier, executable, name, version, extras):
    info = {
        "CFBundleIdentifier": identifier, "CFBundleExecutable": executable,
        "CFBundleName": name, "CFBundleDisplayName": name, "CFBundleDevelopmentRegion": "ko",
        "CFBundlePackageType": "APPL", "CFBundleShortVersionString": version, "CFBundleVersion": version,
        "LSMinimumSystemVersion": MIN_MACOS, "NSHighResolutionCapable": True, **extras,
    }
    with (contents / "Info.plist").open("wb") as handle:
        plistlib.dump(info, handle)


def compile_swift(source, destination, arch):
    destination.parent.mkdir(parents=True, exist_ok=True)
    target = ("arm64" if arch == "arm64" else "x86_64") + "-apple-macos" + MIN_MACOS
    execute("/usr/bin/xcrun", "swiftc", "-O", "-parse-as-library", "-target", target,
            source, "-o", destination)


def sign(path, identifier):
    execute("/usr/bin/codesign", "--force", "--sign", "-", "--timestamp=none", "--identifier", identifier, path)


def build_bundle(stage, temp, version, arch):
    app = stage / (APP_NAME + ".app")
    contents = app / "Contents"
    resources = contents / "Resources"
    resources.mkdir(parents=True)
    runtime = put_runtime(resources, arch, temp)
    workspace = resources / "workspace"
    copy_workspace(workspace)
    install_dependencies(runtime, workspace, arch)
    # The official Node binary keeps its upstream signing and entitlements.
    execute("/usr/bin/codesign", "--verify", "--strict", runtime / "bin/node")
    compile_swift(HERE / "WorkspaceApp.swift", contents / "MacOS/Workspace", arch)
    shutil.copyfile(HERE / "AppIcon.icns", resources / "AppIcon.icns")
    write_plist(contents, BUNDLE_ID, "Workspace", APP_NAME, version, {
        "CFBundleIconFile": "AppIcon", "LSApplicationCategoryType": "public.app-category.productivity",
        "NSAppTransportSecurity": {"NSAllowsLocalNetworking": True},
    })
    helper = contents / "Helpers/Workspace Mac Control.app"
    helper_contents = helper / "Contents"
    compile_swift(ROOT / "native/mac-control.swift", helper_contents / "MacOS/mac-control", arch)
    write_plist(helper_contents, HELPER_ID, "mac-control", "작업실 Mac 조작", "1", {
        "LSUIElement": True, "NSScreenCaptureUsageDescription": "선택한 창의 화면을 작업실에 표시합니다.",
        "NSAccessibilityUsageDescription": "선택한 창에서 요청한 조작을 수행합니다.",
    })
    sign(helper, HELPER_ID)
    lock = json.loads((workspace / "package-lock.json").read_text())
    entries = [f"{key.removeprefix('node_modules/')} {value['version']} ({value.get('license', 'see package')})"
               for key, value in sorted(lock["packages"].items()) if key]
    (resources / "ThirdPartyNotices.txt").write_text(
        f"Node.js {NODE_VERSION}: runtime/LICENSE\n"
        "npm: runtime/lib/node_modules/npm/LICENSE and individual package notices.\n"
        "Workspace: workspace/LICENSE. Dependency licenses and notices are distributed in workspace/node_modules.\n\n"
        + "\n".join(entries) + "\n")
    sign(app, BUNDLE_ID)
    execute("/usr/bin/codesign", "--verify", "--deep", "--strict", app)
    return app


def verify_server(app, temp):
    # Finder-launched apps can be reached through aliases, including /var and /private/var.
    with tempfile.TemporaryDirectory(prefix="installed-", dir=temp) as raw:
        home = Path(raw)
        linked_app = home / app.name
        linked_app.symlink_to(app, target_is_directory=True)
        resources = linked_app / "Contents/Resources"
        env = {"PATH": "/usr/bin:/bin", "HOME": raw, "TMPDIR": raw,
               "GYEOT_HOME": str(home / ".gyeot"), "GYEOT_PORT": "0", "WORKSPACE_DESKTOP": "1"}
        with subprocess.Popen([resources / "runtime/bin/node", resources / "workspace/server.mjs"],
                              env=env, cwd=home, stdout=subprocess.PIPE, text=True) as proc:
            try:
                if not select.select([proc.stdout], [], [], 15)[0]:
                    raise RuntimeError("설치본 서버가 준비되지 않았습니다.")
                origin = re.search(r"http://127\.0\.0\.1:\d+", proc.stdout.readline())
                if not origin:
                    raise RuntimeError("설치본 서버의 시작 주소가 없습니다.")
                with urlopen(origin[0] + "/", timeout=5) as response:
                    if response.status != 200 or b"<html" not in response.read().lower():
                        raise RuntimeError("설치본 작업실 화면을 열 수 없습니다.")
                with urlopen(origin[0] + "/api/skills", timeout=5) as response:
                    if len(json.load(response)["skills"]) < len(SKILLS):
                        raise RuntimeError("설치본의 기본 스킬을 확인하세요.")
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()


@contextmanager
def mounted_image(image, directory):
    execute("/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", directory, image,
            stdout=subprocess.DEVNULL)
    try:
        yield directory
    finally:
        execute("/usr/bin/hdiutil", "detach", directory, stdout=subprocess.DEVNULL)


def build(args):
    version = json.loads((ROOT / "package.json").read_text())["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("macOS 버전은 숫자 세 자리로 지정하세요.")
    target_dir = args.output_dir.resolve()
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / ((APP_NAME + ".app") if args.app_only else f"내-작업실-{version}-mac-{args.arch}.dmg")
    if target.exists():
        raise FileExistsError(f"이미 같은 결과물이 있습니다. 다른 --output-dir을 지정하세요: {target}")
    # Place staging beside the output for atomic publication and cleanup after failed builds.
    with tempfile.TemporaryDirectory(prefix=".workspace-build-", dir=target_dir) as raw:
        temp = Path(raw)
        stage = temp / "stage"
        stage.mkdir()
        app = build_bundle(stage, temp, version, args.arch)
        native_arch = {"arm64": "arm64", "x86_64": "x64"}[platform.machine()] == args.arch
        if args.app_only:
            if native_arch:
                verify_server(app, temp)
            app.rename(target)
        else:
            (stage / "Applications").symlink_to("/Applications", target_is_directory=True)
            image = temp / target.name
            execute("/usr/bin/hdiutil", "create", "-quiet", "-volname", APP_NAME, "-srcfolder", stage,
                    "-fs", "HFS+", "-format", "UDZO", "-imagekey", "zlib-level=6", image)
            execute("/usr/bin/hdiutil", "verify", "-quiet", image)
            mount = temp / "verify"
            mount.mkdir()
            with mounted_image(image, mount):
                execute("/usr/bin/codesign", "--verify", "--deep", "--strict", mount / app.name)
                if native_arch:
                    verify_server(mount / app.name, temp)
                if os.readlink(mount / "Applications") != "/Applications":
                    raise RuntimeError("Applications 설치 링크가 올바르지 않습니다.")
            image.rename(target)
    print(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=NODE_HASHES,
                        default={"arm64": "arm64", "x86_64": "x64"}.get(platform.machine(), "arm64"))
    parser.add_argument("--output-dir", type=Path, default=ROOT.parent)
    parser.add_argument("--app-only", action="store_true", help="Build the .app without making a DMG")
    build(parser.parse_args())
