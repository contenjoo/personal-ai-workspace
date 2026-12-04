import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {constants} from 'node:fs';
import {lstat,open,readdir,realpath} from 'node:fs/promises';
import {basename,extname,isAbsolute,join} from 'node:path';
import {InputError} from './store.mjs';
import {saveUpload,MAX_UPLOAD_BYTES} from './work-files.mjs';

const exec=promisify(execFile);
export async function pickEntrustedFolder() {
  let result;
  try {
    if(process.platform==='darwin') {
      result=await exec('/usr/bin/osascript',['-e','POSIX path of (choose folder with prompt "맡긴 일에서 읽을 자료 폴더를 선택하세요")'],{timeout:180000});
    } else if(process.platform==='win32') {
      const script="[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); Add-Type -AssemblyName System.Windows.Forms; $dlg=New-Object System.Windows.Forms.FolderBrowserDialog; $dlg.ShowNewFolderButton=$false; if($dlg.ShowDialog() -eq 'OK'){[Console]::WriteLine($dlg.SelectedPath)}";
      result=await exec('powershell.exe',['-NoProfile','-STA','-Command',script],{windowsHide:true,timeout:180000});
    } else throw new InputError('폴더 선택은 Mac과 Windows 설치판에서 사용할 수 있습니다.');
  } catch(error) {
    if (error instanceof InputError) throw error;
    if (String(error.stderr).includes('(-128)')) return null;
    throw new InputError('폴더 선택 창을 열 수 없습니다. 기기에서 작업실을 열고 다시 선택해 주세요.');
  }
  return result.stdout.trimEnd() || null;
}
export async function folderReference(chosen) {
  if(!isAbsolute(chosen)) throw new InputError('선택한 폴더를 찾을 수 없습니다.');
  const path=await realpath(chosen);
  const meta=await lstat(path,{bigint:true});
  if(!meta.isDirectory()) throw new InputError('자료 폴더를 선택해 주세요.');
  return {path,name:basename(path)||path,identity:meta.dev+'/'+meta.ino};
}
const types=new Set(['.txt','.md','.csv','.tsv','.json','.docx','.pptx','.xlsx','.pdf','.rtf','.html','.js','.ts','.py','.css','.mp4','.mov','.png','.jpg','.jpeg','.webp','.srt','.vtt']);
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
async function ensureFolder(folder) {
  const actual=await folderReference(folder.path);
  if (actual.identity!==folder.identity || actual.path!==folder.path) throw new InputError('선택한 폴더가 이동되었거나 바뀌었습니다. 위치를 확인해 주세요.');
}
export async function scanFolder(folder) {
  try {
    await ensureFolder(folder);
    const entries=await readdir(folder.path,{withFileTypes:true});
    const files=Object.create(null);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('~$') || !entry.isFile() || !types.has(extname(entry.name).toLowerCase())) continue;
      const stat=await lstat(join(folder.path,entry.name),{bigint:true});
      if(stat.isFile()) files[entry.name]=stamp(stat);
    }
    return files;
  } catch(error) {
    if(error instanceof InputError) throw error;
    throw new InputError('선택한 자료 폴더를 읽을 수 없습니다. 연결·파일 접근 권한을 확인해 주세요.');
  }
}
export async function snapshotFolderChanges(folder,baseline,available,saveProgress,prepared={}) {
  const latest=await scanFolder(folder);
  const changed=Object.keys(latest).sort().filter(name=>latest[name]!==baseline[name]);
  if (!changed.length) return {unchanged:true,baseline:latest};
  if (changed.length>available) throw new InputError('변경된 파일이 한 회차의 첨부 한도('+available+'개)를 넘습니다. 자료를 나눠 주세요.');
  const saved={...prepared};
  const ids=[];
  for(const name of changed) {
    if(saved[name]?.stamp===latest[name]) {ids.push(saved[name].id);continue;}
    const path=join(folder.path,name);
    await ensureFolder(folder);
    const h=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
    try {
      const before=await h.stat({bigint:true});
      if(!before.isFile() || stamp(before)!==latest[name]) throw new InputError('자료가 변경 중입니다. 저장이 끝나면 다시 실행해 주세요.');
      if(before.size>BigInt(MAX_UPLOAD_BYTES)) throw new InputError('폴더의 파일이 업로드 크기 한도를 넘습니다.');
      const stream=h.createReadStream({autoClose:false});
      let meta;
      try {meta=await saveUpload(stream,name,{durable:true});} finally {stream.destroy();}
      if(stamp(await lstat(path,{bigint:true}))!==latest[name]) throw new InputError('자료가 변경 중입니다. 저장이 끝나면 다시 실행해 주세요.');
      await ensureFolder(folder);
      saved[name]={id:meta.id,stamp:latest[name]};
      saveProgress(saved);
      ids.push(meta.id);
    } finally {await h.close();}
  }
  return {ids,baseline:latest};
}
