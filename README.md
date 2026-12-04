# 개인 AI 작업실

한 채팅에 요청과 파일을 넣으면 연결한 AI가 결과를 작성하고 로컬 도구가 실제 문서·코드·영상을 만든다. 독립적인 일이 섞인 요청은 문서·코딩·데이터·영상 담당으로 나눌 수 있다. 영상은 채팅에서 바로 재생하고, 결과 파일은 같은 대화에서 다운로드하고 수정할 수 있다. 이 저장소의 자체 코드는 [MIT](LICENSE)다.

## 설치 파일 받기

| 내 컴퓨터 | 다운로드 | 설치 |
|---|---|---|
| Windows x64 | [Windows 설치 파일 (.exe)](https://github.com/contenjoo/personal-ai-workspace/releases/latest/download/Workspace-Windows-x64-Setup.exe) | 설치 파일을 실행한 뒤 시작 메뉴에서 **내 작업실**을 연다. |
| Apple Silicon Mac · macOS 14 이상 | [Mac 설치 파일 (.dmg)](https://github.com/contenjoo/personal-ai-workspace/releases/latest/download/Workspace-macOS-arm64.dmg) | DMG를 열고 **내 작업실**을 **응용 프로그램** 폴더로 옮긴다. |
| Intel Mac · macOS 14 이상 | [Intel Mac 설치 파일 (.dmg)](https://github.com/contenjoo/personal-ai-workspace/releases/latest/download/Workspace-macOS-x64.dmg) | DMG를 열고 **내 작업실**을 **응용 프로그램** 폴더로 옮긴다. |

Mac에서는  메뉴의 **이 Mac에 관하여**에서 칩 이름을 확인할 수 있다. M으로 시작하는 칩이면 Apple Silicon용을 선택한다. 설치 파일의 버전과 SHA-256은 [GitHub Releases](https://github.com/contenjoo/personal-ai-workspace/releases/latest)에서 확인한다.

Mac용은 로컬 서명본으로 Apple 공증을 받지 않았다. Windows 설치 파일에는 게시자 인증서 서명이 없다. 보안 정책에 따라 첫 실행이 차단되거나 게시자 확인 경고가 표시될 수 있다.

**처음 실행하면** 왼쪽 **사용할 AI → 연결 관리**에서 본인의 AI 구독을 연결한다. 다른 컴퓨터에 설치하면 그 컴퓨터에서 계정에 로그인한다. Node.js와 npm은 앱에 들어 있다. 파일 형식별 변환 도구는 **설정 → 문서·영상 도구**에서 확인한다. Windows에서 앱 화면을 여는 데는 Microsoft Edge WebView2 Runtime이 필요하다.

### 설치판 업데이트

앱은 시작할 때와 사용 중 한 시간마다 [작업실 GitHub Releases](https://github.com/contenjoo/personal-ai-workspace/releases)의 최신 정식 버전을 확인한다. 더 높은 버전이 공개되면 작업실에 새 버전 안내와 현재 기기에 맞는 설치 파일 링크가 나타난다. 설정에서 직접 업데이트를 확인할 수 있다. 닫기 버튼을 누르면 해당 버전의 안내만 숨겨진다. 업데이트 안내를 처음 도입한 버전은 0.13.2다. 이전 설치판 사용자는 이 기능이 포함된 버전을 한 번 직접 설치해야 한다.

## Codex·Claude Code·Gemini CLI 대화 가져오기

왼쪽 메뉴의 **로컬 기록 가져오기**에서 원본 도구를 고른다. 제목이나 프로젝트를 검색하고 **가져오기**를 누르면 그 시점의 대화가 작업실에 저장된다. 같은 대화를 다시 선택하면 기존 사본이 열린다. 원본 파일은 그대로 두며, 가져오는 동안 모델을 호출하지 않는다.

작업실 대화에는 사용자 메시지와 AI 답변이 표시된다. 도구 실행 로그와 내부 추론은 제외한다. 이어서 질문하면 선택한 AI가 최근 메시지를 참고한다. 파일과 기존 터미널 세션의 실행 상태는 포함되지 않는다. 대화 한 건의 가져오기 한도는 원본 1 GiB, JSON 한 줄 64 MiB, 대화 본문 8 MiB, 메시지 12,000개다. 한도를 넘으면 해당 대화 전체를 가져오지 않고 이유를 표시한다. 기본 위치는 Codex의 `~/.codex/sessions` 및 `archived_sessions`, Claude Code의 `~/.claude/projects`, Gemini CLI의 `~/.gemini/tmp` 안에 있는 프로젝트별 `chats` 폴더다. 실행기에서 설정한 `CODEX_HOME` 또는 `CLAUDE_CONFIG_DIR`도 사용할 수 있다.

## 맡긴 일

채팅 입력창에서 **맡긴 일**을 선택해 지금 한 번, 지정 시각 한 번, 매일·평일·매주 중 하나로 등록한다. 사용할 AI와 원래 대화가 등록 내용에 함께 저장된다. 왼쪽 **맡긴 일**에서 다음 실행, 현재 단계, 마지막 결과를 열 수 있다. 반복 업무는 일시정지·재개하거나 지금 한 번 실행할 수 있다.

예를 들어 “평일 아침 8시, 회의 자료 폴더에 새 파일이 있으면 회의 준비 문서를 만들어 줘”라고 입력한 뒤 폴더와 시간을 확인한다. 폴더 선택기는 이 기기의 실제 폴더를 지정한다. 숨김 파일과 하위 폴더는 제외하며, 지원하는 문서·텍스트·일부 코드·미디어 파일의 추가 및 수정을 확인한다. 기존 파일을 포함할지 선택할 수 있고 한 번에 처리할 첨부는 최대 8개다. 변화가 없는 회차에는 모델을 호출하지 않는다.

Mac·Windows 설치판의 작업 실행기는 대화창과 별도로 동작한다. 컴퓨터가 켜지고 사용자가 다시 로그인하면 저장된 업무와 마지막으로 확정된 결과를 읽는다. 잠자는 동안 놓친 반복 실행은 최신 자료로 한 번 보충한다. 결과는 원래 대화에 붙으며, 이미 전달된 회차는 다시 만들지 않는다. 연결 상태를 알 수 없는 외부 변경은 확인 상태로 남긴다. 현재 열어 둔 브라우저나 Mac 창의 조작은 일반 대화에서 이용한다.

## 소스로 실행

Node.js 22.20.0 이상과 npm이 필요하다. 저장소를 복제하거나 소스 ZIP을 풀고, `package.json`이 있는 폴더에서 다음 명령을 실행한다.

```sh
npm ci
npm start
```

[로컬 작업실 열기](http://127.0.0.1:4817). macOS와 Linux에서는 `GYEOT_PORT=4818 npm start`처럼 포트를 바꿀 수 있다. 작업 기록의 기존 기본 경로와 환경변수는 이전 버전과 호환된다.

macOS에서 설치판을 직접 빌드하려면 Xcode Command Line Tools와 Python 3.9 이상을 설치하고 `python3 desktop/build-mac.py`를 실행한다. Windows 설치판을 빌드하고 설치·실행을 검사하는 순서는 [Windows 빌드 워크플로](.github/workflows/windows-installer.yml)에 있다.

## AI 구독 연결

데스크톱에서는 왼쪽 메뉴 아래의 **사용할 AI**에서 구독을 고른다. 연결을 추가하거나 상태를 확인하려면 **연결 관리**를 연다. 첫 연결 전에는 **AI 구독 연결하기**가 표시된다. 모바일에서는 왼쪽 위 메뉴 버튼에서 같은 항목을 찾을 수 있다.

| 연결 | 방법 |
|---|---|
| ChatGPT · Codex | 공식 Codex CLI에서 `codex login`으로 ChatGPT에 로그인한 뒤 앱을 연다. |
| Claude · Claude Code | 공식 Claude Code CLI에서 본인 Claude 구독으로 로그인한다. 앱에서 새로고침한 뒤 연결된 Claude를 선택한다. |
| Gemini · Google Antigravity | 공식 Antigravity CLI `agy`를 설치한다. 기존 계정이 있으면 연결 상태를 새로고침하고, 처음 쓰는 기기는 **Google 계정 연결**을 눌러 공식 로그인을 마친다. 연결된 Gemini 모델을 조율자나 팀원으로 선택할 수 있다. [Google 공식 설치](https://antigravity.google/docs/getting-started?tab=cli) |
| ChatGPT 직접 연결 | 왼쪽 메뉴의 구독 연결 화면에서 ChatGPT 로그인 후 앱에 필요한 플랜 권한을 승인한다. 지원 모델과 사용 한도는 해당 계정에 따라 달라진다. |
| Claude Desktop · Google Antigravity | 연결 관리에 표시된 MCP 구성을 사용하는 앱에 추가하면 저장된 선호를 읽고 일정·초안을 이 작업실에 남길 수 있다. |

모델은 연결된 구독별로 고를 수 있다. **구독 기본 모델**을 선택하면 해당 구독의 기본 설정을 사용한다. **자동 팀 구성**은 사용 가능한 다른 구독 계열의 모델을 팀에 추가한다. 구독 계열이 하나뿐이어도 같은 모델을 조율자와 팀원으로 각각 실행한다. 직접 구성하려면 왼쪽 **+ 팀원 모델 추가**에서 조율자를 포함해 최대 3명을 지정한다. 세 명 모두 같은 모델을 골라도 각자 배정된 업무를 독립적으로 수행한다. 조율자가 요청에 맞춰 역할과 선후관계를 정하고 팀원의 작업 결과를 모아 같은 채팅에 하나의 답변과 산출물을 제공한다. 각 호출은 사용한 구독의 사용량에 반영된다.

모델 사용량은 선택한 계정의 조건을 따른다. CLI 인증은 각 공식 CLI가 관리한다. [Codex 인증](https://developers.openai.com/codex/auth/) · [Claude Code 인증·사용 조건](https://code.claude.com/docs/en/legal-and-compliance)

## AI 사용량

왼쪽 **AI 사용량**에서 연결한 구독의 사용률, 초기화 시각과 마지막 확인 시각을 본다. **새로고침**은 Codex의 `account/rateLimits/read`와 Claude Code의 로컬 `/usage`, Antigravity CLI의 `agy usage --json`을 사용한다. 모델에 질문하지 않고 공급자가 반환한 구간을 표시한다. 직접 로그인한 ChatGPT 연결은 해당 계정의 공식 설정 링크를 제공한다.

같은 화면의 **작업실 사용량**에는 계측을 시작한 뒤의 모델 호출 수와 공급자가 보고한 입력·출력 토큰을 누적한다. 팀원과 후속 작업의 호출도 사용한 연결에 집계한다. 일부 응답에서 토큰이 빠지면 실제로 측정된 호출 수를 표시한다. 입력 토큰에는 캐시에 쓰거나 캐시에서 읽은 입력이 포함된다.

## 에이전트의 작업 과정 보기

문서나 코드 작업을 맡기면 채팅의 **작업 현장**에서 담당자, 배정받은 일, 현재 상태를 확인할 수 있다. 포인터는 작업을 시작하거나 인계를 받는 팀원 카드로 이동한다. 담당자가 보낸 문장이나 파일의 일부가 인계 기록에 표시되고, 최종 파일은 같은 대화에서 받을 수 있다. 독립적인 과제는 동시에 진행될 수 있다.

끝난 대화는 브라우저 주소로 다시 열 수 있다. **과정 다시 보기**는 저장된 실행 기록을 재생하며 구독을 다시 호출하지 않는다. 활동 기록을 저장하기 시작한 버전부터 지원한다.

## 작업 화면과 결과 미리보기

- **웹 작업**은 채팅에 “작업실 브라우저로 https://example.com 을 열고 Learn more를 눌러서 확인한 내용을 워드 문서로 정리해 줘”처럼 맡긴다. **작업 화면** 탭에서 실제 페이지, 팀원이 마지막으로 누른 위치와 현재 조작자를 본다. 특정 페이지에서 시작하려면 왼쪽 **커넥트 → 작업실 브라우저**에서 주소를 열고 요청한다. 팀원이 같은 창을 차례로 사용하며 조사한 주소를 대화에 남긴다.
- **직접 조작**하려면 **내가 조작**을 누른다. 작업실의 웹 화면을 클릭하거나 스크롤할 수 있다. 로그인 정보는 별도로 열린 전용 Chrome 창에 입력한다. **팀에 돌려주기**를 누르면 팀이 현재 페이지를 다시 읽고 이어간다. 전용 브라우저는 개인 프로필과 분리된다. 브라우저 에이전트는 공개 웹페이지를 읽고 공개 링크 이동·검색·스크롤을 수행한다.
- **Mac 앱**은 **커넥트 → Mac 조작**에서 실제로 쓸 창을 고른 뒤 채팅으로 요청한다. 사용자에게 보이는 화면은 선택한 창의 캡처다. 팀은 앱이 손쉬운 사용에 공개한 버튼과 검색 필드 등의 컨트롤을 조작한다. 사용자가 조작권을 가져오면 그 앱 창에서 직접 작업한다. Mac 설치판에는 창 조작 도구가 들어 있다. 처음 연결할 때 macOS의 화면 기록과 손쉬운 사용 권한을 허용한다. 소스로 직접 실행할 때는 도구를 빌드할 Xcode Command Line Tools도 필요하다.
- **결과 미리보기**에서 파일을 선택한다. Mac에서는 Word·PowerPoint·Excel·PDF의 첫 페이지를 열 수 있고, 추출 가능한 문서는 본문도 읽을 수 있다. 코드는 텍스트로 열리고 MP4는 바로 재생된다. **다운로드**로 원본을 저장할 수 있다. 완료된 대화도 왼쪽 기록에서 다시 열 수 있다.
- 브라우저 자동화는 Playwright와 설치된 Chrome 또는 Chromium을 사용한다. 실행 파일을 직접 지정하려면 `WORKSPACE_CHROME_PATH`를 설정한다. 브라우저와 Mac 창의 MCP는 각각 등록할 수 있다. 창을 연결한 후 **MCP 설정 복사**로 받은 설정은 해당 세션에서만 동작한다. 세션을 종료하거나 서버를 다시 시작하면 새 창을 연결하고 설정을 다시 복사한다.

## 채팅에서 스킬 찾고 실행하기

기본 스킬은 문서 작성, 영상 편집, 코드 작성, 표·데이터 정리, 회의 준비 다섯 가지다. 예를 들어 CSV를 첨부해 “지역별 매출을 합산하고 결과를 한 장짜리 보고서로 만들어 줘”라고 보내면, 선택한 AI가 요청과 첨부를 보고 필요한 스킬을 조합한다. 각 스킬의 작업 지침을 결과 작성에 사용하며, 대화 기록의 **적용한 스킬**에서 사용 내역을 확인할 수 있다.

설치된 목록에 필요한 스킬이 없으면 작업실이 Vercel Skills에서 공개 스킬을 찾아 이 작업실에 설치하고, 같은 요청을 이어서 처리한다. 예를 들어 “Remotion으로 5초짜리 제목 애니메이션의 TSX 소스 파일만 작성해 줘”라고 보낸다. 범용 코드 작성 스킬이 있어도 Remotion 작업에 필요한 전문 지침이 부족하면 검색한다. 대화 결과에 새로 설치한 스킬의 출처와 실제 적용한 스킬이 표시된다. 맞는 스킬이 없거나 검색·설치에 실패한 경우도 해당 대화에서 확인할 수 있다. 설치 목록은 왼쪽 **스킬**에서 확인한다.

인사나 간단한 질문, 설치된 스킬로 충분한 요청은 외부 검색 없이 처리한다. 검색이 필요할 때는 작업 분야를 나타내는 공개 주제어만 스킬 디렉터리에 전송한다. 요청 원문과 첨부 본문은 이 검색에 보내지 않는다.

원하는 스킬을 직접 지정해 설치할 수도 있다.

1. 왼쪽 **스킬 → 스킬 추가**를 연다. **스킬 찾아보기**에서 원하는 스킬의 공개 GitHub 저장소와 이름을 확인한다. [스킬 디렉터리](https://skills.sh/)
2. 예를 들어 저장소에 `vercel-labs/agent-skills`, 스킬 이름에 `web-design-guidelines`를 입력하고 **작업실에 설치**를 누른다. 공개 저장소 설치에는 GitHub나 Vercel 로그인이 필요하지 않다. [예시 스킬 원본](https://github.com/vercel-labs/agent-skills/tree/main/skills/web-design-guidelines)
3. 같은 채팅에서 파일을 첨부하고 요청한다. 스킬이 참고하는 자료나 실행 도구가 추가로 필요하면 요청과 함께 제공하거나 해당 도구를 연결해야 한다. Google Drive·Calendar 자료는 **커넥트**에서 해당 서비스의 읽기 권한을 먼저 연결한다.

설치에는 공식 Vercel Skills CLI를 사용한다. Mac 설치판은 데이터 폴더의 `skill-workspace/`, 소스 실행판은 프로젝트 폴더를 사용한다. 각 폴더 안에 내려받은 스킬(`.agents/skills/`)과 출처 및 해시(`skills-lock.json`)가 저장된다. 소스 버전에서 설치판으로 옮길 때는 기존 소스 폴더에서 `node desktop/import-skills.mjs`를 한 번 실행하면 등록된 스킬을 복사한다. CLI에서 후보를 확인하려면 작업실 폴더에서 `npm run skills -- add vercel-labs/agent-skills --list`를 실행한다. [공식 CLI](https://github.com/vercel-labs/skills)

작업실 자체 코드와 기본 스킬 다섯 개, Vercel Skills CLI는 MIT 라이선스로 상업적 이용이 가능하며 재배포 시 해당 저작권·라이선스 고지를 보존해야 한다. 나중에 추가한 스킬에는 각 제작자가 지정한 조건이 적용된다. 상업 제품에 포함할 때는 해당 스킬과 자료의 라이선스를 확인한다. [작업실 라이선스](LICENSE) · [CLI 라이선스](https://github.com/vercel-labs/skills/blob/main/LICENSE)

## 채팅에서 영상 만들기

“봄 워크숍을 소개하는 6초짜리 세로 영상을 만들어 줘. 첫 장면 제목은 ‘봄의 시작’으로 하고 마지막에 날짜를 보여줘.”라고 요청한다. 선택한 AI가 요청에 맞는 스킬을 고르고 작업실용 장면 TSX를 작성한다. 작업실은 그 장면을 로컬에서 렌더링한다. 대화에 나타난 MP4를 재생하거나 내려받을 수 있고, 함께 제공되는 TSX로 구성을 확인하거나 고칠 수 있다.

장면에는 한글·다국어 문구, 사각형과 원, JooShow에서 확인한 단계별 스크린샷을 배치할 수 있다. 요소마다 등장 시간, 지속 시간, 페이드·슬라이드·떠오르기 효과를 지정할 수 있다. 가로·세로·정사각형, 최대 180초의 무음 H.264 MP4를 지원한다. 한국어 문구 렌더링에는 운영체제의 한글 글꼴이 필요하다. macOS는 Apple SD Gothic Neo, Windows는 맑은 고딕, Linux는 Noto Sans CJK KR을 권장한다.

장면 소스는 작업실 전용 선언형 TSX다. 렌더러는 허용된 `Video`, `Scene`, `Text`, `Rect`, `Circle`, `Image` 요소와 숫자·문자열 속성을 해석한다. 스크린샷 없이 만든 TSX는 소스 폴더에서 `node video-render.mjs 입력.tsx 출력.mp4`로 다시 렌더링할 수 있다. 일반 React 또는 Remotion 컴포넌트의 소스 코드만 필요하면 채팅에서 “TSX 소스만 작성해 줘”라고 명시한다.

### JooShow 가이드를 영상으로 만들기

“joo.show에서 Canva 가이드를 찾아 줘”라고 하거나 공개 가이드의 주소를 붙이고 “이 가이드의 단계를 12초짜리 설명 영상으로 만들어 줘”라고 요청한다. 공개 MCP에서 제목과 단계 설명을 조회하고, 영상에 쓰는 단계의 스크린샷을 원본 비율로 배치할 수 있다. 채팅의 출처에서 사용한 가이드를 다시 열 수 있다. [JooShow](https://joo.show) · [공개 갤러리](https://joo.show/gallery)

### EasyCut에서 이어서 편집하기

이 컴퓨터에 EasyCut이 설치되어 있으면 작업실의 MP4 결과에서 **EasyCut에서 편집**을 누르거나 제작 요청에 “EasyCut에서 열어 줘”를 덧붙인다. 작업실이 MP4를 로컬 앱에 전달하면 EasyCut에서 클립을 편집할 수 있다. “지금 EasyCut 프로젝트 상태를 알려줘”라고 하면 EasyCut의 로컬 MCP에서 프로젝트 정보를 조회한다. 앱을 설치하지 않은 컴퓨터에서는 MP4를 내려받아 다른 기기로 옮길 수 있다.

## 커넥트의 MCP 플러그인

왼쪽 **커넥트**에서 필요한 서비스 카드만 연결한다. Drive와 Calendar는 각자 표준 입출력(stdio)을 사용하는 MCP 서버다. 한 채팅에서 두 서비스가 필요하면 작업실이 두 서버를 각각 호출한다. 검색 결과를 문서나 표로 가공할 때는 선택한 AI에 필요한 정보가 전달된다.

| 플러그인 | 제공하는 MCP 도구 | 채팅에서 맡길 일 |
|---|---|---|
| Google Drive | `google_drive_search_files` | “드라이브에서 제안서 찾아줘.” 파일 이름, 수정 시각, 원본 링크를 반환한다. |
| Google Calendar | `google_calendar_list_events` | “다음 주 내 일정 알려줘.” 기본 캘린더에서 요청 기간의 일정 이름, 시간, 원본 링크를 반환한다. |
| 작업실 브라우저 | `browser_observe`, `browser_act` | 선택한 전용 웹 세션에서 페이지 읽기, 이동, 검색, 스크롤. |
| Mac 조작 | `mac_window_observe`, `mac_window_frame`, `mac_window_action` | 선택한 Mac 창 관찰, 캡처와 컨트롤 조작. |
| Canva | 연결된 계정에 제공되는 Canva MCP 도구 | 기존 디자인을 검색하고 문구 변경 초안을 확인한다. 적용 후 PDF·이미지 등을 채팅에서 열거나 내려받는다. |
| JooShow | `search_guides`, `get_guide`, `get_jooshow_info` | 공개 가이드 검색, 단계 확인, 사용법 조회. |
| EasyCut | 설치된 EasyCut의 `get_project_state` | 현재 프로젝트 상태를 확인한다. MP4 열기는 로컬 앱의 미디어 열기 기능으로 수행한다. |

### Canva 연결하기

왼쪽 **커넥트 → Canva**에서 연결한다. Claude Code에 Canva가 이미 연결돼 있으면 **Claude의 Canva 연결 사용**을 선택한다. Claude Code의 공식 제어 채널이 계정의 Canva MCP 도구를 호출하고, GPT와 Claude가 같은 채팅에서 그 결과를 사용할 수 있다. 연결된 Canva 도구 확인과 조회에는 별도 Claude 모델 호출이 필요하지 않다.

“내 Canva에서 최근 수정한 디자인 세 개 찾아줘”라고 하면 디자인 제목과 원본 링크가 나온다. 이어서 “첫 번째 디자인의 1페이지에서 ‘봄 모집’을 ‘여름 모집’으로 바꿔서 PDF로 줘”라고 하면 변경 전후 문구가 표시된다. **변경 적용**을 누르거나 채팅으로 “적용해”라고 하면 Canva 원본에 저장하고 요청한 파일을 대화에 첨부한다. **취소**를 눌러 초안을 폐기할 수 있다. “첫 번째 디자인을 PNG로 줘”처럼 내보내기만 요청할 수도 있다. 지원하는 파일 형식과 편집 가능 여부는 디자인 및 Canva 계정의 권한에 따른다.

다른 Canva 계정을 직접 연결하려면 개발자 포털에서 작업실 전용 앱의 Canva MCP를 켜고 카드에 표시된 콜백 주소를 등록한다. 작업실에 클라이언트 ID와 시크릿을 설정하거나 서버 환경 변수 `WORKSPACE_CANVA_CLIENT_ID`, `WORKSPACE_CANVA_CLIENT_SECRET`을 사용한다. **조회 권한으로 연결**은 `design:meta:read`를 요청한다. 문구 변경과 파일 내보내기를 사용하려면 **편집·내보내기 권한으로 연결**을 선택한다. 이미 조회용으로 연결했다면 **편집·내보내기 권한 추가**를 누르고 Canva에서 `design:content:read`와 `design:content:write`를 추가로 승인한다. 추가 동의를 취소하면 기존 조회 연결을 계속 사용할 수 있다. [Canva 공식 안내](https://www.canva.dev/docs/apps/mcp/access/)

### 내 Google 계정 연결하기

왼쪽 **커넥트**에서 Drive 또는 Calendar의 **Google 계정으로 연결**을 누른다. 기기의 기본 브라우저에 열린 Google 화면에서 사용할 계정을 고르고 해당 서비스의 읽기 권한을 허용한다. 작업실로 돌아와 해당 카드에 **연결됨**이 표시되면 채팅에서 사용할 수 있다. 서비스별로 다른 Google 계정을 선택할 수도 있다.

### 처음 설치하는 운영자의 Google 앱 등록

한 번 등록한 데스크톱 OAuth 클라이언트를 작업실에서 사용한다. 운영자가 제공하는 설치판에서는 사용자가 클라이언트를 만들거나 JSON을 입력할 필요가 없다. 개인 Google 데이터 접근은 사용자마다 별도로 동의한다.

1. 작업실 전용 Google Cloud 프로젝트에서 사용할 API를 켠다. [Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) · [Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com)
2. Google Auth Platform에서 동의 화면을 설정하고 **데스크톱 앱** 유형의 OAuth 클라이언트를 발급한다. 외부 사용자용 테스트 앱은 사용할 Google 계정을 테스트 사용자에 추가한다. 데이터 액세스에는 필요한 범위인 `drive.metadata.readonly` 또는 `calendar.events.readonly`를 등록한다. [Google Auth Platform](https://console.cloud.google.com/auth/overview)
3. 로컬에서 설정하려면 **설정**의 Google 연결 관리자 항목에 발급받은 데스크톱 앱 JSON을 등록한다. 관리형 설치에서는 서버 실행 환경에 `GOOGLE_CLIENT_ID`와 `GOOGLE_CLIENT_SECRET`을 제공하거나, `GOOGLE_DESKTOP_CLIENT_FILE`로 해당 설치용 JSON 경로를 지정할 수 있다. 공식 소스와 기본 MCP 설치 파일에는 실제 클라이언트 정보와 사용자 토큰을 포함하지 않는다.

Drive는 파일 이름의 앞부분을 검색하고, 최근 파일 최대 200개에서는 이름 중간의 단어도 찾는다. 본문 요약은 파일을 채팅에 첨부해 요청할 수 있다. Calendar는 읽기 전용이다. 각 카드에서 연결을 해제해도 다른 플러그인의 연결은 유지된다. Google 계정 전체에서 이 OAuth 앱의 권한을 철회하면 같은 계정으로 연결한 두 서비스에 영향을 줄 수 있다. [Google 계정의 연결된 앱](https://myaccount.google.com/connections)

### 외부 MCP 앱에서 사용하기

- **MCPB 설치를 지원하는 앱**에서는 커넥트의 서비스 카드에서 해당 설치 파일을 받아 연다. 패키지는 `plugin-bundles/google-drive.mcpb`와 `plugin-bundles/google-calendar.mcpb`에 들어 있다. 실행에는 Node.js 22.13 이상이 필요하다. [MCPB 형식](https://github.com/modelcontextprotocol/mcpb)
- **로컬 stdio MCP 서버를 등록하는 앱**에서는 카드의 설정을 복사하고 해당 서버 항목을 기존 `mcpServers`에 추가한다. 명령과 인수를 따로 받는 클라이언트는 같은 `command`와 `args`를 사용한다.
- 같은 컴퓨터에서 커넥트로 해당 서비스를 한 번 인증하면 웹 화면을 닫은 뒤에도 외부 앱이 해당 도구를 실행할 수 있다. 등록 설정에는 토큰이나 OAuth 보안 비밀번호가 들어가지 않는다. 데이터 폴더는 기본 `~/.gyeot`이고, 변경한 경우 외부 앱에도 동일한 `GYEOT_HOME`을 지정한다. 설치 관리자는 데스크톱 앱 JSON을 애플리케이션 폴더의 `google-desktop-client.json`에 별도로 배치할 수도 있다. 선택한 계정의 토큰은 사용자별 로컬 데이터 폴더에 저장한다.

Google 인증 정보는 데이터 폴더의 `google-connector.sqlite`에 운영체제 사용자 전용 파일 권한으로 저장한다. 공용 OAuth 클라이언트를 외부 사용자에게 배포할 때는 Google의 범위별 검증 요건을 확인한다. [데스크톱 OAuth 안내](https://developers.google.com/identity/protocols/oauth2/native-app) · [Drive 권한 등급](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)

## 한 줄로 맡길 수 있는 일

- “첨부한 회의 메모를 읽고 합의 사항과 담당자를 워드 문서로 만들어 줘.” Markdown 원고를 Pandoc이 실제 DOCX로 변환한다. PPTX 슬라이드도 지원한다.
- “이 영상을 처음 5초만 남기고 9:16 무음 영상으로 만들어 줘.” FFmpeg가 새 MP4를 만들고 FFprobe로 결과를 확인한다. 구간 자르기, 비율 맞춤, 0.25~4배속과 무음을 조합할 수 있다.
- “브라우저에서 쓸 타이머를 HTML 파일 하나로 만들어 줘.” 실제 소스 파일을 내려받고 후속 요청으로 수정할 수 있다. 앱은 임의의 생성 코드를 호스트에서 실행하지 않는다.
- “첨부한 CSV의 지역별 합계를 정리하고 발표 자료와 계산 예시 코드를 만들어 줘.” 독립적인 산출물은 역할별로 작성한다. 실제 Excel 파일은 한 시트의 일반 셀 표로 만들 수 있다. 입력이 없거나 읽을 수 없는 형식일 때는 자료가 필요하다고 응답한다.
- ChatGPT · Codex에서 웹 검색을 명시적으로 요청하면 공개 웹을 검색하고 확인한 출처를 결과에 표시한다. 다른 연결에서는 첨부 자료와 제공한 내용을 사용한다.
- “내일 오후 2시부터 3시까지 회의를 잡아 줘.” 제공된 정보로 로컬 일정 파일을 만들고, 작업 기록에서 시작 알림을 등록할 수 있다. 알림은 화면을 열어 둔 동안 작동한다.

Word·PowerPoint 변환에는 `pandoc`, Excel 생성·읽기에는 Python 3 표준 라이브러리, 텍스트 PDF 읽기에는 Poppler의 `pdftotext`, 영상에는 `ffmpeg`와 `ffprobe`가 실행 경로에 있어야 한다. 새 장면을 렌더링하려면 FFmpeg에 `ass` 필터(libass)와 `libx264` 인코더가 필요하다. FFmpeg는 설치한 빌드의 라이선스를 따르며, TSX 구문 분석에 쓰는 Babel은 MIT로 배포된다. 외부 도구는 소스 ZIP에 포함하지 않는다. 예약·결제·외부 메시지 발송에는 별도의 서비스 연결과 실행 권한이 필요하며 이번 버전에서 완료로 처리하지 않는다.

## 내 데이터

서버는 `127.0.0.1`에 바인딩한다. 요청·결과·선호·알림, 첨부 파일, 결과물은 로컬 데이터 폴더(기본 `~/.gyeot`)에 보관한다. 선택한 AI에는 요청, 선호, 현재 대화에 필요한 최근 문맥과 문서·텍스트 발췌 또는 영상 메타데이터가 전달된다. 첨부는 요청당 최대 8개, 파일당 300 MiB이며 텍스트 발췌는 파일당 최대 18,000자다. 텍스트 PDF는 앞 60쪽까지 읽고 스캔 PDF의 OCR은 지원하지 않는다. 원본 영상 편집은 로컬에서 수행한다. 생성 코드는 첨부파일로 다운로드한다. 데이터 폴더는 `GYEOT_HOME`으로 지정할 수 있다.

MCP 설정의 `gyeot_preferences`는 선호를 읽고, `gyeot_save_draft`는 사용자가 저장을 요청한 초안과 일정 한 건을 기록한다. 이전 설치와의 호환을 위해 도구 식별자를 유지한다. [MCP 서버 등록](https://modelcontextprotocol.io/docs/develop/connect-local-servers)

```sh
npm test
```
