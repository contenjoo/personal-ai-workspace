import { execFile, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { InputError } from './store.mjs';
import { cleanName, findArtifact } from './work-files.mjs';

const exec = promisify(execFile);
const macBundle = 'EasyCut.app';
const mcpProtocol = '2025-06-18';

function installedBinary() {
  let candidates;
  if (process.platform === 'darwin') {
    candidates = ['/Applications', join(homedir(),'Applications')].map(dir => join(dir,macBundle,'Contents','MacOS','EasyCut'));
  } else if (process.platform === 'win32') {
    const bases = [process.env.LOCALAPPDATA, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'Programs'),
      process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean);
    candidates = bases.flatMap(base => ['EasyCut.exe','easycut-windows.exe'].map(exe => join(base,'EasyCut',exe)));
  } else return;
  return candidates.find(path => { try { accessSync(path,constants.X_OK); return true; } catch { return false; } });
}

export function easyCutMcpConfig() {
  const command = installedBinary();
  return command ? {command,args:['--mcp']} : null;
}

export async function easyCutStatus() {
  return {installed:Boolean(installedBinary()), platform:process.platform};
}

function explicitRequest(request) {
  return (typeof request === 'string' ? request : '').replace(/"[^"\n]*"|'[^'\n]*'|\x60[^\x60\n]*\x60|“[^”\n]*”|‘[^’\n]*’/gu,' ');
}
const appName = '(?:easy\\s*cut|이지\\s*컷)';
export function requestsEasyCutOpen(request) {
  const text = explicitRequest(request);
  if (/(?:하지|열지|보내지|넘기지|가져오지|띄우지)\s*(?:마|말)|방법|사용법|어떻게|how (?:do|can|to)|do not|don't|instead of|without opening/i.test(text)) return false;
  return new RegExp(appName + '(?:에서|에|으로|로|을|를)?\\s*(?:이\\s*영상(?:을)?\\s*)?(?:열어|보내|넘겨|띄워|가져와|가져오|불러와|이어\\s*편집해|편집해)(?:\\s*(?:줘|주|주세요|줄래|보자|라)|\\s*$)','i').test(text)
    || new RegExp('\\b(?:open|send|import|edit)\\b[^.!?\\n]{0,60}\\b(?:in|to|into|with)\\s+' + appName + '\\b','i').test(text);
}

export function requestsEasyCutState(request) {
  const text = explicitRequest(request);
  return new RegExp(appName,'i').test(text) && /(?:상태|타임라인|프로젝트|클립|재생헤드|편집 중인|몇\s*초|해상도|프레임률|status|timeline|playhead|project state)/i.test(text)
    && /(?:상태(?:는|[?？]|$)|조회|알려|보여|확인|몇|어때|뭐|무엇|어떤|얼마|현재|지금|status|show|check|what)/i.test(text)
    && !/(?:조회|확인)하지\s*(?:마|말)|방법|사용법/i.test(text);
}

// EasyCut's native stdio transport accepts one JSON-RPC message per line. Only the
// read-only project summary tool is exposed to automatic workspace queries.
function readNativeState(command) {
  const messages = [
    {id:1,method:'initialize',params:{protocolVersion:mcpProtocol,capabilities:{},clientInfo:{name:'personal-agent-workspace',version:'1'}}},
    {method:'notifications/initialized',params:{}},
    {id:2,method:'tools/call',params:{name:'get_project_state',arguments:{}}},
  ];
  return new Promise((resolve,reject) => {
    const child = execFile(command,['--mcp'],{timeout:6000,maxBuffer:2*1024*1024,windowsHide:true},(error,stdout) => {
      if (error) return reject(new InputError('EasyCut MCP의 응답을 받지 못했습니다. 설치와 실행 상태를 확인하세요.'));
      try {
        const replies = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
        const init = replies.find(r => r.id === 1)?.result;
        const result = replies.find(r => r.id === 2)?.result;
        if (init?.serverInfo?.name !== 'easycut' || init.protocolVersion !== mcpProtocol || !Array.isArray(result?.content)) throw Error();
        const text = result.content.find(block => block.type === 'text')?.text;
        if (typeof text !== 'string') throw Error();
        if (result.isError && /먼저 여세요|실행 중이 아닙니다|연결할 수 없습니다|not running|run EasyCut|cannot connect/i.test(text)) return resolve(null);
        if (result.isError) throw Error();
        resolve(text);
      } catch { reject(new InputError('EasyCut MCP에서 편집 상태를 확인하지 못했습니다.')); }
    });
    child.stdin.on('error', () => {}); // The execFile callback reports a closed or failed binary.
    child.stdin.end(messages.map(message => JSON.stringify({jsonrpc:'2.0',...message})).join('\n')+'\n');
  });
}

export async function readEasyCutProjectState({command=installedBinary(),readState=readNativeState} = {}) {
  if (!command) return {state:'unavailable'};
  const raw = await readState(command);
  if (raw === null) return {state:'inactive'};
  const header = /^전체 길이 ([\d.]+)초, 재생헤드 ([\d.]+)초, 캔버스 (\d+)×(\d+), ([\d.]+)fps\r?$/m.exec(raw);
  const media = /^미디어:[ \t]*(.*)$/m.exec(raw);
  const tracks = [...raw.matchAll(/^트랙 \d+[^\n:]*: 클립 (\d+)개\r?$/gm)];
  if (!header || !media || !tracks.length) throw new InputError('EasyCut 타임라인 요약 형식을 읽을 수 없습니다.');
  const [,durationSeconds, playheadSeconds, width, height, fps] = header.map(Number);
  if (![durationSeconds,playheadSeconds,width,height,fps].every(Number.isFinite)) throw new InputError('EasyCut 영상 정보를 읽을 수 없습니다.');
  const clips = tracks.reduce((total,match) => total + Number(match[1]),0);
  const hasMedia = Boolean(media[1].trim());
  return {state:clips ? 'ready' : hasMedia ? 'library' : 'empty',durationSeconds,playheadSeconds,width,height,fps,tracks:tracks.length,clips,hasMedia};
}

function mediaName(name) {
  let result = cleanName(name);
  if (process.platform === 'win32') {
    result = result.replace(/[<>:"|?*]/g,'_');
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(result)) result='_'+result;
  }
  return result;
}

async function namedMediaFile(entry) {
  const dir = join(entry.dir, 'easycut-media');
  const name = mediaName(entry.meta.name);
  const destination = join(dir,name);
  async function checkExisting() {
    try {
      if (!(await lstat(dir)).isDirectory()) throw new InputError('EasyCut 전달 폴더를 사용할 수 없습니다.');
      const data = await lstat(destination);
      if (!data.isFile() || data.size !== entry.meta.size) throw new InputError('EasyCut에 전달할 영상 사본을 확인할 수 없습니다.');
      return true;
    } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  if (await checkExisting()) return destination;
  const info = await lstat(entry.file);
  if (!info.isFile() || !info.size || info.size !== entry.meta.size) throw new InputError('작업실 MP4의 실제 파일을 확인할 수 없습니다.');
  const staging = await mkdtemp(join(entry.dir,'.easycut-'));
  try {
    const target = join(staging,name);
    // Keep the original download independent from any edits saved over the imported media.
    await copyFile(entry.file,target,constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    try { await rename(staging,dir); }
    catch (error) {
      if (!['EEXIST','ENOTEMPTY','EPERM'].includes(error.code) || !(await checkExisting())) throw error;
    }
  } finally { await rm(staging,{force:true,recursive:true}); }
  return destination;
}

async function openMedia(command, file) {
  if (process.platform === 'darwin') {
    const app = dirname(dirname(dirname(command)));
    if (basename(app) !== macBundle) throw new InputError('EasyCut 앱 경로를 확인해 주세요.');
    await exec('/usr/bin/open',['-a',app,file],{timeout:12_000});
    return;
  }
  // Windows EasyCut reads media from its startup arguments and imports it.
  await new Promise((resolve,reject) => {
    const child = spawn(command,[file],{stdio:'ignore',detached:true,windowsHide:false});
    child.once('error',reject);
    child.once('spawn',()=>{ child.unref(); resolve(); });
  });
}

export async function openEasyCutArtifact(id,{command=installedBinary(),open=openMedia} = {}) {
  if (!command) throw new InputError('이 컴퓨터에서 EasyCut을 찾을 수 없습니다. MP4를 내려받아 EasyCut의 미디어 가져오기로 여세요.');
  const entry = await findArtifact(id);
  if (!entry || entry.meta.id !== id || entry.meta.kind !== 'video' || extname(entry.meta.name).toLowerCase() !== '.mp4') {
    throw new InputError('이 작업실에서 만든 MP4 파일을 선택해 주세요.');
  }
  try {
    const file = await namedMediaFile(entry);
    await open(command,file);
    return {opened:true,name:entry.meta.name};
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('EasyCut으로 영상을 보내지 못했습니다. MP4를 내려받아 미디어 가져오기로 여세요.');
  }
}
