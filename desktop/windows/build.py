"""Build the per-user Windows x64 installer using Python 3.9+, .NET 10 and Inno Setup 6."""
from pathlib import Path
from zipfile import ZipFile
import argparse
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
NODE_VERSION = "22.23.5"
# https://nodejs.org/dist/v22.23.5/SHASUMS256.txt
NODE_SHA256 = "4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3"
WEBVIEW_BOOTSTRAPPER = "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
ASSET = "Workspace-Windows-x64-Setup.exe"


def run(*args, **options):
    return subprocess.run([str(arg) for arg in args], check=True, **options)


def download(url, target):
    run("curl.exe", "--fail", "--silent", "--show-error", "--location", "--retry", "3",
        "--proto", "=https", "--proto-redir", "=https", "--max-time", "300", "-o", target, url)


def bundle_node(runtime, temp):
    archive = temp / f"node-v{NODE_VERSION}-win-x64.zip"
    download(f"https://nodejs.org/dist/v{NODE_VERSION}/{archive.name}", archive)
    with archive.open("rb") as source:
        digest = hashlib.sha256()
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != NODE_SHA256:
        raise ValueError("The Node archive did not match the pinned official checksum.")
    prefix = archive.stem + "/"
    with ZipFile(archive) as package:
        for name in package.namelist():
            if not name.startswith(prefix) or name.endswith("/"):
                continue
            relative = name[len(prefix):]
            if relative not in ("node.exe", "npm", "npx", "npm.cmd", "npx.cmd", "LICENSE") and not relative.startswith("node_modules/npm/"):
                continue
            target = runtime / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            with package.open(name) as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst)


def stage_workspace(destination):
    # The two installers ship the same public resources and the same five built-in skills.
    spec = importlib.util.spec_from_file_location("workspace_release", HERE.parent / "build-mac.py")
    mac_builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mac_builder)
    mac_builder.copy_workspace(destination)


def bundle_notices(stage):
    target = stage / "licenses"
    target.mkdir()
    shutil.copyfile(ROOT / "LICENSE", target / "workspace.txt")
    # The exact restored dependency versions are recorded by the SDK.
    assets = json.loads((HERE / "obj/project.assets.json").read_text(encoding="utf-8-sig"))
    wanted = {"microsoft.web.webview2", "microsoft.netcore.app.runtime.win-x64", "microsoft.windowsdesktop.app.runtime.win-x64"}
    for folder in assets["packageFolders"]:
        for name in wanted:
            root = Path(folder) / name
            if not root.is_dir():
                continue
            for path in root.glob("*/*"):
                if path.is_file() and path.name.lower().startswith(("license", "third-party", "thirdparty")):
                    shutil.copyfile(path, target / f"{name}-{path.parent.name}-{path.name}")


def build(output):
    compiler = shutil.which("ISCC.exe") or str(Path(os.environ["ProgramFiles(x86)"]) / "Inno Setup 6/ISCC.exe")
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    output.mkdir(parents=True, exist_ok=True)
    if (output / ASSET).exists():
        raise FileExistsError(output / ASSET)
    with tempfile.TemporaryDirectory(prefix="workspace-win-build-") as path:
        temp = Path(path)
        stage = temp / "app"
        workspace = stage / "workspace"
        runtime = stage / "runtime"
        run("dotnet", "publish", HERE / "Workspace.csproj", "-c", "Release", "-r", "win-x64", "--self-contained", "true",
            "-p:DebugType=None", "-p:DebugSymbols=false", f"-p:Version={version}", "-o", stage)
        bundle_notices(stage)
        stage_workspace(workspace)
        bundle_node(runtime, temp)
        env = dict(os.environ, npm_config_userconfig="NUL", npm_config_update_notifier="false")
        run(runtime / "node.exe", runtime / "node_modules/npm/bin/npm-cli.js", "ci", "--omit=dev", "--ignore-scripts",
            "--no-audit", "--no-fund", cwd=workspace, env=env)
        bootstrap = temp / "MicrosoftEdgeWebview2Setup.exe"
        download(WEBVIEW_BOOTSTRAPPER, bootstrap)
        # Evergreen has a stable URL but its signed payload is updated by Microsoft.
        run("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
            "$sig=Get-AuthenticodeSignature -LiteralPath $env:WORKSPACE_WEBVIEW_BOOTSTRAPPER; "
            "if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|, )O=Microsoft Corporation(,|$)') {throw 'Invalid Microsoft WebView2 bootstrapper signature'}",
            env=dict(os.environ, WORKSPACE_WEBVIEW_BOOTSTRAPPER=str(bootstrap)))
        run(compiler, "/Qp", f"/DStage={stage}", f"/DBootstrap={bootstrap}", f"/DProductVersion={version}",
            f"/O{temp}", HERE / "installer.iss")
        shutil.move(str(temp / ASSET), output / ASSET)
    print(output / ASSET)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=ROOT.parent / "windows-dist")
    args = parser.parse_args()
    if sys.platform != "win32":
        parser.error("Build this installer on 64-bit Windows.")
    build(args.output_dir.resolve())
