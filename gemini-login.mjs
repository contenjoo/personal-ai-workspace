import {execFile} from 'node:child_process';
import {mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {findGeminiCli,geminiLoginEnvironment} from './gemini-provider.mjs';
import {InputError} from './store.mjs';

const run=promisify(execFile);
let pending;

async function launch() {
  const binary=await findGeminiCli();
  if (!binary) throw new InputError('공식 Google Antigravity CLI를 설치한 뒤 다시 연결해 주세요.');
  const env=await geminiLoginEnvironment();
  const directory=join(tmpdir(),'personal-workspace-google-login');
  await mkdir(directory,{recursive:true,mode:0o700});
  try {
    if (process.platform === 'darwin') {
      const script=[
        'on run argv',
        'set loginCommand to "cd " & quoted form of (item 2 of argv) & " && /usr/bin/env -u GEMINI_API_KEY -u GOOGLE_API_KEY -u AGY_ADC_AUTH"',
        'repeat with n from 3 to count of argv',
        'set loginCommand to loginCommand & " " & quoted form of (item n of argv)',
        'end repeat',
        'set loginCommand to loginCommand & " " & quoted form of (item 1 of argv) & " acp --login"',
        'tell application "Terminal"',
        'activate','do script loginCommand','end tell','end run',
      ].join('\n');
      const profile=['HOME','XDG_CONFIG_HOME','XDG_DATA_HOME'].filter(key=>env[key]).map(key=>key+'='+env[key]);
      await run('/usr/bin/osascript',['-e',script,binary,directory,...profile],{timeout:10000});
    } else if (process.platform === 'win32') {
      const cmd='Start-Process -FilePath $env:WORKSPACE_GOOGLE_LOGIN_CLI -ArgumentList @("acp","--login") -WorkingDirectory $env:WORKSPACE_GOOGLE_LOGIN_DIR';
      await run('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',cmd],{
        timeout:10000,windowsHide:true,env:{...env,WORKSPACE_GOOGLE_LOGIN_CLI:binary,WORKSPACE_GOOGLE_LOGIN_DIR:directory},
      });
    } else {
      throw new InputError('터미널에서 agy acp --login을 실행한 뒤 연결 상태를 새로고침하세요.');
    }
    return {opened:true};
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('Google 로그인 터미널을 열 수 없습니다. 터미널에서 agy acp --login을 실행해 주세요.');
  }
}

export function startGeminiLogin() {
  return pending ??= launch().finally(()=>{pending=undefined;});
}
