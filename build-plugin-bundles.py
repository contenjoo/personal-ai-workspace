"""Build each local Google MCP extension from the server sources, using Python 3."""
import io
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parent
OUTPUT = ROOT / "plugin-bundles"
SERVER_SOURCES = (
    "google-mcp-server.mjs", "google-mcp.mjs", "google-connect.mjs",
    "mcp-stdio.mjs", "store.mjs",
)
PLUGINS = (
    ("drive", "Google Drive", "google_drive_search_files", "파일명을 검색해 수정일과 원본 링크를 확인합니다."),
    ("calendar", "Google Calendar", "google_calendar_list_events", "기본 캘린더에서 지정한 기간의 일정과 원본 링크를 확인합니다."),
)


def build(service, title, tool, description):
    name = "google-" + service
    manifest = {
        "manifest_version": "0.3",
        "name": name,
        "display_name": title + " · 개인 AI 작업실",
        "version": "1.0.0",
        "description": description,
        "long_description": "개인 AI 작업실의 왼쪽 커넥트에서 " + title + "에 먼저 연결하세요. "
                            "이 플러그인은 같은 컴퓨터에 저장된 해당 서비스의 조회 권한을 사용합니다.",
        "author": {"name": "개인 AI 작업실 기여자"},
        "license": "MIT",
        "tools": [{"name": tool, "description": description}],
        "compatibility": {"runtimes": {"node": ">=22.13.0"}},
        "user_config": {
            "data_directory": {
                "type": "directory", "title": "작업실 데이터 폴더",
                "description": "작업실에서 GYEOT_HOME을 변경했다면 같은 폴더를 선택하세요.",
                "required": False, "default": "${HOME}/.gyeot",
            }
        },
        "server": {
            "type": "node",
            "entry_point": "server/index.mjs",
            "mcp_config": {
                "command": "node", "args": ["${__dirname}/server/index.mjs"],
                "env": {"GYEOT_HOME": "${user_config.data_directory}"},
            },
        },
    }
    entry = "import { serveGoogleMcp } from './google-mcp-server.mjs';\n\n"
    entry += f"await serveGoogleMcp('{service}');\n"
    files = {
        "manifest.json": (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode(),
        "server/index.mjs": entry.encode(),
        "LICENSE": (ROOT / "LICENSE").read_bytes(),
    }
    for filename in SERVER_SOURCES:
        files["server/" + filename] = (ROOT / filename).read_bytes()

    stream = io.BytesIO()
    with ZipFile(stream, "w") as archive:
        for path, content in sorted(files.items()):
            info = ZipInfo(path, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, content, compress_type=ZIP_DEFLATED)
    output = OUTPUT / (name + ".mcpb")
    payload = stream.getvalue()
    if not output.exists() or output.read_bytes() != payload:
        output.write_bytes(payload)
    print(output.name)


if __name__ == "__main__":
    OUTPUT.mkdir(exist_ok=True)
    for plugin in PLUGINS:
        build(*plugin)
