import {spawn} from 'node:child_process';
import {tmpdir} from 'node:os';
import {isAbsolute} from 'node:path';
import {windowsProvider} from './tool-paths.mjs';

// The binary owns its login. Never pass API keys or inference endpoint overrides to it.
export function cliEnvironment() {
  const keys = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ComSpec', 'PATHEXT', 'SystemRoot', 'CLAUDE_CODE_GIT_BASH_PATH', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'TMPDIR', 'TEMP', 'TMP', 'LANG'];
  return Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]]));
}

export function spawnProviderCli(binary,args,options) {
  if (isAbsolute(binary)) return spawn(binary,args,{...options,shell:false});
  const launch=process.platform==='win32' ? windowsProvider(binary) : {command:binary,args:[]};
  return spawn(launch.command,[...launch.args,...args],{...options,shell:false});
}

export function runCli(binary, args, { cwd = tmpdir(), input = '', timeout = 8000, env = cliEnvironment(), onProtocolEvent } = {}) {
  return new Promise((resolve, reject) => {
    const processGroup = process.platform !== 'win32';
    const child = spawnProviderCli(binary, args, {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
      shell: false, detached: processGroup, windowsHide: true,
    });
    let output = '';
    let stdout = '';
    let bytes = 0;
    let failure;
    let partialLine='';
    let inputSent=false;
    function stop(reason) {
      if (failure) return;
      failure = new Error(reason);
      if (!child.pid) return;
      try {
        if (processGroup) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* The process may already have exited. */ }
    }
    const timer = setTimeout(() => stop('AI 응답 시간이 초과됐습니다. 다시 시도해 주세요.'), timeout);
    function collect(chunk, stream) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 2 * 1024 * 1024) return stop('AI 응답이 너무 큽니다. 요청을 나눠 주세요.');
      const part = chunk.toString('utf8');
      output += part;
      if (stream !== 'stdout') return;
      stdout += part;
      if (!onProtocolEvent || failure) return;
      partialLine+=part;
      const lines=partialLine.split('\n');
      partialLine=lines.pop();
      try {
        for (const line of lines) if (line.trim()) {
          if (onProtocolEvent(JSON.parse(line)) && !inputSent) {
            inputSent=true;
            child.stdin.end(input);
          }
        }
      } catch {stop('Gemini 실행 권한을 확인할 수 없어 요청을 중단했습니다.');}
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => collect(chunk, 'stdout'));
    child.stderr.on('data', chunk => collect(chunk, 'stderr'));
    child.stdin.on('error', () => {}); // A failed startup can close stdin before the prompt is written.
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else resolve({ code, output, stdout });
    });
    if (!onProtocolEvent) child.stdin.end(input);
  });
}
