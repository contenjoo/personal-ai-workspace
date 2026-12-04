import { renderTsxVideo, parseVideoTsx } from './video-render.mjs';
import { getJooShowImages } from './jooshow-mcp.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { InputError } from './store.mjs';
import {pythonTool} from './tool-paths.mjs';

export const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;
const maxPreview = 18000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const demuxers = new Map([
  ['.mov', 'mov'], ['.mp4', 'mov'], ['.m4v', 'mov'], ['.webm', 'matroska'],
  ['.mkv', 'matroska'], ['.avi', 'avi'],
]);
const textGroups = {
  code: 'html htm css scss js mjs cjs jsx ts tsx py rb java kt kts go rs c cc cpp h hpp cs swift php sh bash zsh ps1 sql lua r dart vue svelte asm toml ini yaml yml xml svg graphql proto diff patch ipynb',
  data: 'json jsonl ndjson csv tsv geojson',
  text: 'md markdown txt rst log vtt srt ass tex env ics',
};
const kinds = new Map(Object.entries(textGroups).flatMap(([kind, list]) =>
  list.split(' ').map(extension => ['.' + extension, kind])));
const aspectSizes = { '9:16': [720, 1280], '16:9': [1280, 720], '1:1': [720, 720] };
const mimeTypes = new Map([
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pdf','application/pdf'], ['.png','image/png'], ['.jpg','image/jpeg'], ['.gif','image/gif'],
  ['.mp4', 'video/mp4'], ['.csv', 'text/csv; charset=utf-8'], ['.json', 'application/json'],
]);
const safeMarkdown = 'markdown-raw_html-raw_tex-raw_attribute-yaml_metadata_block';

export function cleanName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim() === '.' || value.trim() === '..' ||
      /[/\\\u0000-\u001f\u007f]/u.test(value) || Buffer.byteLength(value) > 240) {
    throw new InputError('파일 이름에 경로나 제어 문자를 넣을 수 없습니다.');
  }
  return value.trim().normalize('NFC');
}
function kindOf(name) {
  const ext = extname(name).toLowerCase();
  if (demuxers.has(ext)) return 'video';
  if (['.png','.jpg','.gif'].includes(ext)) return 'image';
  if (ext === '.xlsx') return 'data';
  if (['.docx','.pptx','.pdf'].includes(ext)) return 'document';
  if (['Dockerfile', 'Makefile', 'README', 'LICENSE', '.gitignore'].includes(name)) return 'text';
  return kinds.get(ext) || 'file';
}
function location(role, id = '') {
  return join(process.env.GYEOT_HOME || join(homedir(), '.gyeot'), 'work-files', role, id);
}
async function makeEntry(role, name) {
  const id = randomUUID();
  const dir = location(role, id);
  await mkdir(location(role), { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 });
  return { dir, file: join(dir, 'payload'), meta: { id, name, kind: kindOf(name) } };
}
async function finishEntry(entry, flush=false) {
  const meta = { ...entry.meta, size: (await stat(entry.file)).size };
  await writeFile(join(entry.dir, 'meta.json'), JSON.stringify(meta), { flag: 'wx', mode: 0o600, flush });
  return meta;
}
async function findEntry(id, roles) {
  if (typeof id !== 'string' || !uuid.test(id)) return undefined;
  for (const role of roles) {
    const dir = location(role, id);
    try {
      return { dir, file: join(dir, 'payload'), meta: JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return undefined;
}
export async function findArtifact(id) {
  return findEntry(id,['artifacts']);
}
export async function saveUpload(req, filename, {durable=false}={}) {
  const name = cleanName(filename);
  if (Number(req.headers?.['content-length']) > MAX_UPLOAD_BYTES) {
    req.resume?.();
    throw new InputError('첨부 파일은 하나에 300 MiB까지 올릴 수 있습니다.');
  }
  const entry = await makeEntry('uploads', name);
  try {
    const handle = await open(entry.file, 'wx', 0o600);
    let total = 0;
    const hash=createHash('sha256');
    try {
      const reader = req.iterator ? req.iterator({ destroyOnReturn: false }) : req;
      for await (const chunk of reader) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += bytes.length;
        if (total > MAX_UPLOAD_BYTES) {
          req.resume?.();
          throw new InputError('첨부 파일은 하나에 300 MiB까지 올릴 수 있습니다.');
        }
        await handle.writeFile(bytes);
        hash.update(bytes);
      }
      if (durable) await handle.sync();
    } finally { await handle.close(); }
    entry.meta.sha256=hash.digest('hex');
    const meta=await finishEntry(entry,durable);
    if (durable && process.platform!=='win32') {
      await syncPath(entry.dir);
      await syncPath(location('uploads'));
    }
    return meta;
  } catch (error) {
    await rm(entry.dir, { recursive: true, force: true });
    throw error;
  }
}

async function contentHash(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function syncPath(path,mode='r') {
  const handle=await open(path,mode);
  try {await handle.sync();} finally {await handle.close();}
}

async function stageOutput(id,name) {
  const parent=location('staging',id);
  await mkdir(parent,{recursive:true,mode:0o700});
  // Only this run's incomplete output can be reclaimed, and never while its writer is alive.
  for (const child of await readdir(parent,{withFileTypes:true})) {
    const owner=child.isDirectory() && /^(\d+)-[a-f0-9-]{36}$/i.exec(child.name);
    if (!owner) continue;
    try {process.kill(Number(owner[1]),0);}
    catch(error){if(error.code==='ESRCH')await rm(join(parent,child.name),{recursive:true,force:true});}
  }
  const dir=join(parent,process.pid+'-'+randomUUID());
  await mkdir(dir,{mode:0o700});
  return {dir,file:join(dir,'payload'),meta:{id,name,kind:kindOf(name)}};
}

export async function recoverArtifact(id, name) {
  const entry = await findArtifact(id);
  if (!entry) return;
  const {meta,file} = entry;
  try {
    if (meta.id===id && meta.name===name && meta.sha256 && (await stat(file)).size===meta.size &&
        await contentHash(file)===meta.sha256) return meta;
  } catch(error) {if (error.code!=='ENOENT') throw error;}
  throw Object.assign(new InputError('저장한 결과 파일의 내용을 확인할 수 없습니다. 작업실 파일을 확인해 주세요.'),{code:'ENTRUSTED_REVIEW'});
}

// A completed background output has one stable slot per run. Publish the payload and its digest
// together. A crash before publication leaves only a staging file, after publication retries reuse it.
async function writeArtifact(name, stableId, write) {
  if (stableId) {
    const saved=await recoverArtifact(stableId,name);
    if (saved) return saved;
    if (!uuid.test(stableId)) throw new InputError('결과 파일 번호를 확인해 주세요.');
  }
  const entry=stableId?await stageOutput(stableId,name):await makeEntry('artifacts',name);
  let published=false;
  try {
    await write(entry);
    if (!stableId) return await finishEntry(entry);
    entry.meta.sha256=await contentHash(entry.file);
    await syncPath(entry.file,'r+');
    const result=await finishEntry(entry,true);
    if (process.platform!=='win32') await syncPath(entry.dir);
    await mkdir(location('artifacts'),{recursive:true,mode:0o700});
    try {
      await rename(entry.dir,location('artifacts',stableId));
      published=true;
    } catch (error) {
      const winner=await recoverArtifact(stableId,name);
      if (winner) return winner;
      throw error;
    }
    if (process.platform!=='win32') await syncPath(location('artifacts'));
    return result;
  } catch(error) {
    if (!stableId) await rm(entry.dir,{recursive:true,force:true});
    throw error;
  } finally {
    if (stableId && !published) await rm(entry.dir,{recursive:true,force:true});
  }
}

export async function saveExportStream(name,body,limit,validateHeader,stableId) {
  return writeArtifact(cleanName(name),stableId,async entry=>{
    const output=await open(entry.file,'wx',0o600);
    let bytes=0, header=Buffer.alloc(0);
    try {
      for await (const value of body) {
        const chunk=Buffer.from(value);
        bytes+=chunk.length;
        if (bytes>limit) throw new InputError('Canva 결과 파일의 총 용량이 저장 한도를 넘습니다. 페이지를 나누어 주세요.');
        if (header.length<16) header=Buffer.concat([header,chunk.subarray(0,16-header.length)]);
        await output.writeFile(chunk);
      }
      validateHeader(header);
    } finally {await output.close();}
  });
}

// Commands and options are supplied by this module. Model output is passed as data only.
function runTool(bin, args, { input, timeout = 30000, limit = 1024 * 1024, label, cwd = tmpdir() }) {
  if (bin==='python3') {
    const tool=pythonTool();
    if (!tool) throw new InputError('Excel 작업에 필요한 Python 3 설치를 확인해 주세요.');
    bin=tool.command;
    args=[...tool.args,...args];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { shell: false, cwd, stdio: ['pipe','pipe','pipe'], windowsHide: true });
    const output = [];
    let size = 0;
    let failure;
    const stop = message => { failure ||= new InputError(message); child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop(label + ' 시간이 초과됐습니다.'), timeout);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size <= limit) output.push(chunk);
      else stop(label + ' 결과가 너무 큽니다.');
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.once('error', error => {
      clearTimeout(timer);
      reject(new InputError(error.code === 'ENOENT' ? bin + ' 설치를 확인해 주세요.' : label + ' 도구를 시작하지 못했습니다.'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (failure || code !== 0) reject(failure || new InputError(label + '에 실패했습니다. 파일 형식과 내용을 확인해 주세요.'));
      else resolve(Buffer.concat(output));
    });
    child.stdin.end(input);
  });
}

function mediaInputArgs(entry) {
  const fmt = demuxers.get(extname(entry.meta.name).toLowerCase());
  if (!fmt) throw new InputError('지원되는 영상 파일을 첨부해 주세요.');
  // The input demuxer is fixed, so a playlist disguised as a video cannot fetch a URL.
  return ['-protocol_whitelist', 'file', '-f', fmt, ...(fmt === 'mov' ? ['-enable_drefs', '0'] : [])];
}
async function probeVideo(entry) {
  const out = await runTool('ffprobe', ['-v', 'error', ...mediaInputArgs(entry), '-show_entries',
    'format=duration:stream=codec_type,width,height:stream_disposition=attached_pic', '-of', 'json', entry.file],
    { label: '영상 정보 읽기' });
  const info = JSON.parse(out);
  const stream = info.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const duration = Number(info.format?.duration);
  if (!stream?.width || !stream.height || !Number.isFinite(duration) || duration <= 0) {
    throw new InputError('재생 시간과 영상 트랙을 확인할 수 있는 파일을 첨부해 주세요.');
  }
  return { duration, width: stream.width, height: stream.height, hasAudio: info.streams.some(s => s.codec_type === 'audio') };
}
async function previewText(file, bytes) {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(bytes, maxPreview * 4));
    const { bytesRead } = await handle.read(buffer,0,buffer.byteLength,0);
    const content = buffer.subarray(0,bytesRead);
    if (content.includes(0)) return undefined;
    const text = content.toString('utf8');
    return text.slice(0,maxPreview) + (text.length > maxPreview || bytesRead < bytes ? '\n[이후 내용은 생략됨]' : '');
  } finally { await handle.close(); }
}
async function verifiedInput(id) {
  const invalid=()=>Object.assign(new InputError('저장한 첨부 자료의 내용을 확인할 수 없습니다. 원본 파일을 확인해 주세요.'),{code:'ENTRUSTED_REVIEW'});
  try {
    const entry=await findEntry(id,['uploads','artifacts']);
    if (!entry || entry.meta.id!==id) throw invalid();
    const file=await stat(entry.file);
    if (!file.isFile() || file.size!==entry.meta.size || (entry.meta.sha256 && await contentHash(entry.file)!==entry.meta.sha256)) throw invalid();
    return entry;
  } catch (error) {
    if (error.code==='ENOENT' || error instanceof SyntaxError) throw invalid();
    throw error;
  }
}

export async function getInputs(ids,{verify=false}={}) {
  if (!Array.isArray(ids) || ids.length > 8) throw new InputError('첨부 파일은 요청 하나에 8개까지 사용할 수 있습니다.');
  const result = [];
  for (const id of new Set(ids)) {
    const entry = verify ? await verifiedInput(id) : await findEntry(id, ['uploads','artifacts']);
    if (!entry) throw new InputError('첨부 파일을 찾을 수 없습니다. 다시 선택해 주세요.');
    const item = { ...entry.meta };
    if (item.kind === 'video') Object.assign(item, await probeVideo(entry));
    else if (['.docx','.pptx','.xlsx','.pdf'].includes(extname(item.name).toLowerCase())) {
      const format = extname(item.name).slice(1).toLowerCase();
      const text = format === 'xlsx'
        ? await runTool('python3', ['-I',workbookTool,'read',entry.file], { label: 'Excel 표 읽기' })
        : format === 'pdf'
        ? await runTool('pdftotext', ['-enc','UTF-8','-layout','-f','1','-l','60',entry.file,'-'],
          { label: 'PDF 본문 읽기', limit: 8 * 1024 * 1024 })
        : await runTool('pandoc', ['--sandbox','--from='+format,'--to=plain','--wrap=none',entry.file],
          { label: 'Office 문서 읽기', limit: 8 * 1024 * 1024 });
      const value = text.toString('utf8').trim();
      item.text = value.slice(0,maxPreview) + (value.length > maxPreview ? '\n[이후 내용은 생략됨]' : '');
      if (format === 'pdf') item.text = value ? '[PDF 첫 60쪽 이내의 텍스트]\n' + item.text : '[추출 가능한 텍스트가 없는 PDF]';
    } else if (['text','data','code'].includes(item.kind)) item.text = await previewText(entry.file,item.size);
    result.push(item);
  }
  return result;
}

const workbookTool = fileURLToPath(new URL('./work-sheets.py', import.meta.url));

async function writeDocument(entry, content) {
  const ext = extname(entry.meta.name).toLowerCase();
  if (ext === '.xlsx') {
    await runTool('python3', ['-I',workbookTool,'write',entry.file], { input: content, label: 'Excel 문서 만들기', cwd: entry.dir });
  } else if (ext === '.docx' || ext === '.pptx') {
    const format = ext.slice(1);
    await runTool('pandoc', ['--sandbox','--from=' + safeMarkdown,'--to=' + format,'--output=' + entry.file],
      { input: content, label: '문서 만들기', cwd: entry.dir });
  } else {
    if (!['text','data','code'].includes(entry.meta.kind)) throw new InputError('이 결과는 문서·소스·텍스트 파일 형식으로 만들어 주세요.');
    await writeFile(entry.file, content, { flag: 'wx', mode: 0o600 });
  }
}
function audioTempo(speed) {
  const filters = ['asetpts=PTS-STARTPTS'];
  // Keeping each factor in [0.5,2] avoids skipped samples and supports older FFmpeg.
  while (speed > 2) { filters.push('atempo=2'); speed /= 2; }
  while (speed < 0.5) { filters.push('atempo=0.5'); speed *= 2; }
  filters.push('atempo=' + speed);
  return filters.join(',');
}
async function writeVideo(entry, edit, inputs) {
  const input = inputs.find(item => item.id === edit.inputId && item.kind === 'video');
  if (!input) throw new InputError('편집할 영상이 이번 요청에 첨부되어 있지 않습니다.');
  const source = await findEntry(input.id, ['uploads','artifacts']);
  if (!source) throw new InputError('원본 영상을 찾을 수 없습니다.');
  const media = await probeVideo(source);
  const start = edit.start ?? 0, end = edit.end ?? media.duration;
  const speed = edit.speed ?? 1, aspect = edit.aspect ?? 'original';
  if (![start,end,speed].every(Number.isFinite) || start < 0 || end <= start || start >= media.duration ||
      end > media.duration + 0.05 || speed < 0.25 || speed > 4) {
    throw new InputError('구간은 원본 재생 시간 이내로, 배속은 0.25배부터 4배까지 지정해 주세요.');
  }
  if (aspect !== 'original' && !Object.hasOwn(aspectSizes,aspect)) throw new InputError('지원되는 화면 비율은 원본, 9:16, 16:9, 1:1입니다.');
  if (edit.mute != null && typeof edit.mute !== 'boolean') throw new InputError('음소거 설정을 확인해 주세요.');
  const filters = ['setpts=(PTS-STARTPTS)/' + speed];
  if (aspect === 'original') filters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  else {
    const [w,h] = aspectSizes[aspect];
    filters.push('scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1',
      'pad=' + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2', 'setsar=1');
  }
  const audio = !edit.mute && media.hasAudio;
  const args = ['-hide_banner','-nostdin','-loglevel','error','-n',...mediaInputArgs(source),
    '-ss',String(start),'-t',String(Math.min(end,media.duration) - start),'-i',source.file,
    '-map','0:V:0','-vf',filters.join(','),'-c:v','libx264','-preset','veryfast','-crf','21','-pix_fmt','yuv420p',
    ...(audio ? ['-map','0:a:0','-af',audioTempo(speed),'-c:a','aac','-b:a','128k'] : ['-an']),
    '-map_metadata','-1','-map_chapters','-1','-movflags','+faststart','-f','mp4',entry.file];
  await runTool('ffmpeg', args, { timeout: 30 * 60 * 1000, label: '영상 편집' });
  const rendered = await probeVideo(entry);
  const expectedDuration = (Math.min(end,media.duration)-start)/speed;
  if (Math.abs(rendered.duration - expectedDuration) > Math.max(0.5, expectedDuration*0.02) ||
      rendered.hasAudio !== audio || (aspect !== 'original' &&
      (rendered.width !== aspectSizes[aspect][0] || rendered.height !== aspectSizes[aspect][1]))) {
    throw new InputError('완성 영상의 길이·화면·오디오가 요청과 일치하는지 확인할 수 없습니다.');
  }
}
export async function materializeWork({ files = [], videos = [], compositions = [], guideEvidence }, inputs = [], stableIds) {
  if (!Array.isArray(files) || !Array.isArray(videos) || !Array.isArray(compositions) || files.length + videos.length + 2 * compositions.length > 12) {
    throw new InputError('한 요청에서 만들 수 있는 결과 파일은 12개입니다.');
  }
  const artifacts = [];
  async function write(name, writer) {
    const file=await writeArtifact(name,stableIds?.[artifacts.length],writer);
    artifacts.push(file);
  }
  try {
    for (const file of files) {
      const name = cleanName(file?.name);
      if (typeof file.content !== 'string' || Buffer.byteLength(file.content) > 512 * 1024) {
        throw new InputError('텍스트 결과 한 개의 크기가 너무 큽니다.');
      }
      await write(name,entry=>writeDocument(entry,file.content));
    }
    for (const edit of videos) {
      const name = cleanName(edit?.name);
      if (extname(name).toLowerCase() !== '.mp4') throw new InputError('편집 영상은 MP4로 저장해 주세요.');
      await write(name,entry=>writeVideo(entry,edit,inputs));
    }
    for (const composition of compositions) {
      const name = cleanName(composition?.name);
      if (!/\.mp4$/i.test(name)) throw new InputError('새 영상은 MP4로 저장해 주세요.');
      const scene = parseVideoTsx(composition.tsx);
      await write(name,async movie=>{
        const images = scene.assets?.length && guideEvidence ? await getJooShowImages(guideEvidence,scene.assets) : {};
        const timing = await renderTsxVideo({source:composition.tsx,outputPath:movie.file,images});
        Object.assign(movie.meta,{width:timing.width,height:timing.height,duration:timing.duration});
      });
      await write(name.replace(/\.mp4$/i,'.tsx'),entry=>writeDocument(entry,composition.tsx));
    }
    return artifacts;
  } catch (error) {
    if (!stableIds) await discardArtifacts(artifacts);
    throw error;
  }
}
export async function discardArtifacts(artifacts) {
  await Promise.all(artifacts.filter(a => uuid.test(a.id)).map(a => rm(location('artifacts',a.id), {recursive:true,force:true})));
}
export async function sendArtifact(res, id, {preview=false,range,head=false}={}) {
  const entry = await findEntry(id,['artifacts']);
  if (!entry || (preview && !['.mp4','.png','.jpg','.gif'].includes(extname(entry.meta.name).toLowerCase()))) {
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error:'결과 파일을 찾을 수 없습니다.' }));
    return;
  }
  const ext = extname(entry.meta.name).toLowerCase();
  const name = encodeURIComponent(entry.meta.name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  let start=0, end=entry.meta.size-1;
  if (preview && range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const suffix = match && !match[1];
    start = !match ? NaN : suffix ? Math.max(0,entry.meta.size-Number(match[2])) : Number(match[1]);
    end = !match || suffix || !match[2] ? end : Math.min(end,Number(match[2]));
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start>end || start>=entry.meta.size) {
      res.writeHead(416,{'Content-Range':'bytes */'+entry.meta.size}).end();
      return;
    }
  }
  const partial = preview && !!range;
  res.writeHead(partial ? 206 : 200, {
    ...(preview ? {'Accept-Ranges':'bytes'} : {}),
    ...(partial ? {'Content-Range':'bytes '+start+'-'+end+'/'+entry.meta.size} : {}),
    'Content-Type': mimeTypes.get(ext) || 'application/octet-stream',
    'Content-Disposition': (preview ? 'inline' : 'attachment') + "; filename=\"download\"; filename*=UTF-8''" + name,
    'Content-Length': end-start+1,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'",
  });
  if (head || !entry.meta.size) { res.end(); return; }
  await pipeline(createReadStream(entry.file,{start,end}), res);
}
