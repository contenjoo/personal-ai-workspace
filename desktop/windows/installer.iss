#ifndef Stage
  #error Run desktop/windows/build.py to prepare the payload
#endif
#define AppTitle "내 작업실"
#define ProductId "{{AAECB87A-5972-41A7-BDE8-0F51277BBE86}"

[Setup]
AppId={#ProductId}
AppName={#AppTitle}
AppVersion={#ProductVersion}
AppPublisher=개인 AI 작업실 기여자
AppPublisherURL=https://github.com/contenjoo/personal-ai-workspace
DefaultDirName={localappdata}\Programs\PersonalAIWorkspace
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
DisableProgramGroupPage=yes
WizardStyle=modern
SetupIconFile=AppIcon.ico
OutputBaseFilename=Workspace-Windows-x64-Setup
UninstallDisplayIcon={app}\Workspace.exe
Compression=lzma2/normal
SolidCompression=yes
UsePreviousAppDir=yes

[Languages]
Name: "korean"; MessagesFile: "compiler:Languages\Korean.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "{#Bootstrap}"; Flags: dontcopy
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "PersonalAIWorkspace"; ValueData: """{app}\Workspace.exe"" --resume-entrusted"; Flags: uninsdeletevalue

[UninstallRun]
Filename: "{app}\runtime\node.exe"; Parameters: """{app}\workspace\desktop-worker.mjs"" stop"; Flags: runhidden waituntilterminated skipifdoesntexist; RunOnceId: "StopWorkspaceWorker"

[Icons]
Name: "{userprograms}\{#AppTitle}"; Filename: "{app}\Workspace.exe"

[Run]
Filename: "{app}\Workspace.exe"; Description: "{cm:LaunchProgram,{#AppTitle}}"; Flags: nowait postinstall skipifsilent

[Code]
const
  WebViewKey = 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function HasWebView(Root: Integer): Boolean;
var
  Version: string;
begin
  Result := RegQueryStringValue(Root, WebViewKey, 'pv', Version) and
            (Version <> '') and (Version <> '0.0.0.0');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Status: Integer;
begin
  Result := '';
  if FileExists(ExpandConstant('{app}\workspace\desktop-worker.mjs')) then begin
    if not Exec(ExpandConstant('{app}\runtime\node.exe'),
      '"' + ExpandConstant('{app}\workspace\desktop-worker.mjs') + '" stop', '',
      SW_HIDE, ewWaitUntilTerminated, Status) or (Status <> 0) then begin
      Result := '기존 작업실 실행기를 정리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.';
      Exit;
    end;
  end;
  if HasWebView(HKLM32) or HasWebView(HKCU32) or HasWebView(HKCU64) then
    Exit;
  ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
  if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe'), '/silent /install',
              '', SW_HIDE, ewWaitUntilTerminated, Status) then
    Result := 'Microsoft Edge WebView2 설치 프로그램을 실행하지 못했습니다.'
  else if not (HasWebView(HKLM32) or HasWebView(HKCU32) or HasWebView(HKCU64)) then
    Result := Format('Microsoft Edge WebView2 설치를 마치지 못했습니다 (exit %d). 인터넷 연결을 확인하고 다시 설치해 주세요.', [Status]);
end;
