import {accessSync,constants,statSync} from 'node:fs';
import {delimiter,isAbsolute,join,win32} from 'node:path';
import {homedir} from 'node:os';

function regularFile(path) {
  try {return statSync(path).isFile();} catch {return false;}
}

export function pathExecutable(name) {
  for (const dir of (process.env.PATH || '').split(delimiter).filter(isAbsolute)) {
    const file = join(dir, name + (process.platform === 'win32' ? '.exe' : ''));
    try {accessSync(file,constants.X_OK); if (regularFile(file)) return file;} catch { /* Try the next directory. */ }
  }
}

function windowsPath(env) {
  return (env.PATH || '').split(';').map(dir=>dir.replace(/^"(.*)"$/, '$1')).filter(dir=>win32.isAbsolute(dir));
}

// Windows npm shims are batch files. Use the package's known executable or JS entry
// directly so arguments and user prompts are passed literally.
export function windowsProvider(binary, env=process.env, exists=regularFile) {
  const entries = {
    codex: ['@openai','codex','bin','codex.js'],
    claude: ['@anthropic-ai','claude-code','bin','claude.exe'],
  };
  if (binary!=='agy' && !Object.hasOwn(entries,binary)) throw Error('Unknown AI CLI');
  const dirs = windowsPath(env);
  if (binary==='agy' && env.LOCALAPPDATA) dirs.unshift(win32.join(env.LOCALAPPDATA,'agy','bin'));
  if (env.USERPROFILE) dirs.push(win32.join(env.USERPROFILE,'.local','bin'));
  if (env.LOCALAPPDATA) dirs.push(win32.join(env.LOCALAPPDATA,'Programs','OpenAI','Codex','bin'));
  if (env.APPDATA) dirs.push(win32.join(env.APPDATA,'npm'));
  for (const dir of new Set(dirs)) {
    const native = win32.join(dir,binary+'.exe');
    if (exists(native)) return {command:native,args:[]};
    if (binary==='agy') continue; // Antigravity is a native executable, never an npm shim.
    const module = win32.join(dir,'node_modules',...entries[binary]);
    if (exists(module)) return binary==='codex' ? {command:process.execPath,args:[module]} : {command:module,args:[]};
    if (binary==='claude') {
      const legacy = win32.join(dir,'node_modules','@anthropic-ai','claude-code','cli.js');
      if (exists(legacy)) return {command:process.execPath,args:[legacy]};
    }
  }
  throw Object.assign(new Error(binary+' CLI를 찾을 수 없습니다.'), {code:'ENOENT'});
}

export function antigravityExecutable() {
  if (process.platform==='win32') return windowsProvider('agy').command;
  const installed=join(homedir(),'.local','bin','agy');
  for (const file of [installed,pathExecutable('agy')]) {
    if (!file || !regularFile(file)) continue;
    try {accessSync(file,constants.X_OK);return file;} catch { /* Try the PATH installation. */ }
  }
  throw Object.assign(new Error('Antigravity CLI를 찾을 수 없습니다.'),{code:'ENOENT'});
}

export function windowsPython(env=process.env, exists=regularFile) {
  const dirs = windowsPath(env);
  // Bare Python aliases on clean Windows open the Store instead of a Python interpreter.
  const realDirs = dirs.filter(dir=>!/[\\/]Microsoft[\\/]WindowsApps[\\/]?$/i.test(dir));
  for (const name of ['python3.exe', 'python.exe', 'py.exe']) {
    for (const dir of realDirs) {
      const path = win32.join(dir,name);
      if (exists(path)) return {command:path,args:name==='py.exe' ? ['-3'] : []};
    }
  }
}

export function pythonTool() {
  if (process.platform==='win32') return windowsPython();
  const command=pathExecutable('python3');
  return command && {command,args:[]};
}
