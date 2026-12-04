"""Install the built EXE under a disposable Windows user/CI runner and verify the real desktop UI."""
import argparse
import ctypes
from ctypes import wintypes
from contextlib import closing
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from zipfile import ZipFile


def close_window(pid):
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]

    @callback
    def visit(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid:
            user32.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE
        return True

    user32.EnumWindows(visit, 0)


def get(origin, path):
    with urlopen(origin + path, timeout=15) as response:
        return response.read()


def check_ui(installed, scratch, version):
    report = scratch / "rendered.json"
    profile = scratch / "data"
    env = dict(os.environ, GYEOT_HOME=str(profile), GYEOT_PORT="0", WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--disable-gpu")
    process = subprocess.Popen([str(installed / "Workspace.exe"), "--smoke-test-report", str(report)], env=env)
    try:
        deadline = time.monotonic() + 100
        while not report.exists() and time.monotonic() < deadline and process.poll() is None:
            time.sleep(0.3)
        if not report.exists():
            raise RuntimeError(f"WebView2 did not report a rendered window (process status {process.poll()})")
        result = json.loads(report.read_text(encoding="utf-8-sig"))
        assert result["title"] and result["chatInput"] is True and result["formattedAnswer"] is True, result
        origin = result["origin"].rstrip("/")
        assert urlparse(origin).hostname == "127.0.0.1"
        health = json.loads(get(origin, "/api/desktop/identity"))
        assert health["version"] == version and health["app"] == "personal-agent-workspace"
        assert 'id="request"' in get(origin, "/").decode() and len(get(origin, "/style.css")) > 100
        assert len(json.loads(get(origin, "/api/skills"))["skills"]) == 5
        for name in ("google-drive", "google-calendar"):
            with ZipFile(BytesIO(get(origin, f"/plugins/{name}.mcpb"))) as package:
                assert "manifest.json" in package.namelist() and package.testzip() is None
        data = json.dumps({"preferences": "Windows installer smoke"}).encode()
        request = Request(origin + "/api/preferences", data=data, method="PUT",
                          headers={"Content-Type": "application/json", "Origin": origin})
        with urlopen(request, timeout=10) as response:
            assert json.load(response)["preferences"] == "Windows installer smoke"
        print("WebView2 rendered the chat input, title, list, bold text and labeled link. Requests, plugin downloads and preference storage passed.", flush=True)
        close_window(process.pid)
        if process.wait(timeout=25) != 0:
            raise RuntimeError("The installed application did not exit cleanly")
        assert json.loads(get(origin, "/api/desktop/identity"))["instance"] == health["instance"]
        subprocess.run([str(installed / "Workspace.exe"), "--resume-entrusted"], env=env, check=True, timeout=65)
        assert json.loads(get(origin, "/api/desktop/identity"))["instance"] == health["instance"]
        print("Window closure kept the background worker alive; a login invocation reused it.", flush=True)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        subprocess.run([str(installed / "runtime/node.exe"), str(installed / "workspace/desktop-worker.mjs"), "stop"],
                       env=env, check=True, timeout=60)


def verify(setup, version):
    import sqlite3
    with tempfile.TemporaryDirectory(prefix="workspace-windows-smoke-") as directory:
        scratch = Path(directory)
        installed = scratch / "설치 확인"
        switches = ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]
        subprocess.run([str(setup), *switches, f"/DIR={installed}"], check=True, timeout=240)
        uninstaller = next(installed.glob("unins*.exe"))
        try:
            assert (installed / "runtime/node.exe").is_file()
            assert (installed / "workspace/server.mjs").is_file()
            tools_test = Path(__file__).resolve().parents[2] / "test/windows-tools.test.mjs"
            subprocess.run([str(installed / "runtime/node.exe"), "--test", str(tools_test)], check=True, timeout=60)
            check_ui(installed, scratch, version)
        finally:
            subprocess.run([str(uninstaller), *switches], check=True, timeout=120)
        assert not (installed / "Workspace.exe").exists(), "Uninstall did not remove the program"
        with closing(sqlite3.connect((scratch / "data/tasks.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("SELECT text FROM preferences WHERE id=1").fetchone() == ("Windows installer smoke",)
        print("Clean shutdown and uninstall passed. The user's saved preference survived uninstall.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("installer", type=Path)
    options = parser.parse_args()
    if sys.platform != "win32":
        parser.error("This verification requires Windows.")
    manifest = Path(__file__).resolve().parents[2] / "package.json"
    verify(options.installer.resolve(strict=True), json.loads(manifest.read_text(encoding="utf-8"))["version"])
