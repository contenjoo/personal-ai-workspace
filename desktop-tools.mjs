import {pathExecutable,pythonTool} from './tool-paths.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const exec=promisify(execFile);
async function pythonReady(tool) {
  if (!tool) return false;
  const path=tool.command;
  try {
    // macOS may have a developer-tools shim before a Python installation exists.
    if (path==='/usr/bin/python3' && process.platform==='darwin') await exec('/usr/bin/xcode-select',['-p'],{timeout:1500});
    return /^Python 3\./.test((await exec(path,[...tool.args,'-I','--version'],{timeout:2500,windowsHide:true})).stdout);
  } catch {return false;}
}
async function videoTools(ffmpeg,ffprobe) {
  if (!ffmpeg || !ffprobe) return {available:false,detail:'FFmpeg와 ffprobe가 필요합니다.'};
  try {
    const options={timeout:3000,maxBuffer:512*1024,windowsHide:true};
    const [filters,encoders]=await Promise.all([exec(ffmpeg,['-hide_banner','-filters'],options),exec(ffmpeg,['-hide_banner','-encoders'],options)]);
    if (/^\s*[A-Z.]+\s+ass\s/m.test(filters.stdout) && /^\s*[A-Z.]+\s+libx264\s/m.test(encoders.stdout)) return {available:true};
    return {available:false,detail:'새 장면 렌더링에는 libass와 libx264를 지원하는 FFmpeg가 필요합니다.'};
  } catch {return {available:false,detail:'FFmpeg 실행 파일을 확인해 주세요.'};}
}
export async function desktopTools() {
  const [pandoc,pdftotext,ffmpeg,ffprobe]=['pandoc','pdftotext','ffmpeg','ffprobe'].map(pathExecutable);
  const python=pythonTool();
  const [sheets,video]=await Promise.all([pythonReady(python),videoTools(ffmpeg,ffprobe)]);
  return {groups:[
    {name:'Word · PowerPoint',tool:'Pandoc',available:Boolean(pandoc),url:'https://pandoc.org/installing.html'},
    {name:'Excel',tool:'Python 3',available:sheets,url:'https://www.python.org/downloads/'},
    {name:'PDF 본문 읽기',tool:'Poppler',available:Boolean(pdftotext),url:'https://poppler.freedesktop.org/'},
    {name:'영상 렌더링',tool:'FFmpeg',...video,url:'https://ffmpeg.org/download.html'},
  ]};
}
