import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { InputError } from './store.mjs';

export function googleAccountUrl(address, origin) {
  let url;
  try { url = new URL(address); } catch {}
  if (url?.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth' ||
      url.username || url.password || url.hash || url.searchParams.get('redirect_uri') !== origin + '/auth/google/callback') {
    throw new InputError('Google 계정 선택 주소를 확인하지 못했습니다. 다시 연결해 주세요.');
  }
  return url.href;
}

// Only a URL created by the local OAuth flow reaches this launcher. Pass it as
// one argument; Google's query string must never be interpreted by a shell.
export function openGoogleSystemBrowser(url, {platform=process.platform, launch=spawn, timeoutMs=4000} = {}) {
  let command, args;
  switch (platform) {
    case 'darwin':
      command = '/usr/bin/open';
      args = [url];
      break;
    case 'win32':
      command = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
      args = ['url.dll,FileProtocolHandler', url];
      break;
    case 'linux':
      command = 'xdg-open';
      args = [url];
      break;
    default:
      return Promise.resolve(false);
  }
  return new Promise(resolve => {
    let child;
    try {
      child = launch(command, args, {stdio:'ignore', shell:false, windowsHide:true});
    } catch {
      resolve(false);
      return;
    }
    // Some Linux openers wait for the browser to close. Leave the browser
    // running and offer the fallback link if the handoff cannot be confirmed.
    const timer = setTimeout(() => {
      child.unref();
      resolve(false);
    }, timeoutMs);
    const done = opened => {
      clearTimeout(timer);
      resolve(opened);
    };
    child.once('error', () => done(false));
    child.once('exit', code => done(code === 0));
  });
}
