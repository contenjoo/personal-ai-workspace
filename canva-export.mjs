import {InputError} from './store.mjs';
import {discardArtifacts, MAX_UPLOAD_BYTES, recoverArtifact, saveExportStream} from './work-files.mjs';

const formats = new Set(['pdf','png','jpg','gif','pptx','mp4']);
const exportHost = 'export-download.canva.com';
const signatureError = () => new InputError('Canva에서 받은 파일의 형식이 요청한 형식과 다릅니다.');

function exportUrl(value,base) {
  let url;
  try { if (typeof value === 'string' && value.length <= 16384) url = new URL(value,base); } catch {}
  if (url?.protocol !== 'https:' || url.hostname !== exportHost || url.port || url.username || url.password || url.hash) {
    throw new InputError('Canva 공식 내보내기 다운로드 주소를 확인할 수 없습니다.');
  }
  return url;
}

function matchesSignature(format,head) {
  if (format==='pdf') return head.subarray(0,5).toString('ascii') === '%PDF-';
  if (format==='png') return head.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (format==='jpg') return head.subarray(0,3).equals(Buffer.from([255,216,255]));
  if (format==='gif') return /^GIF8[79]a/.test(head.toString('ascii',0,6));
  if (format==='pptx') return head.subarray(0,4).equals(Buffer.from([80,75,3,4]));
  return head.length>=12 && head.toString('ascii',4,8)==='ftyp';
}

function baseName(title) {
  let result='';
  for (const ch of String(title || 'Canva 디자인').normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu,' ')) {
    if (Buffer.byteLength(result+ch)>176) break;
    result+=ch;
  }
  result=result.trim().replace(/[. ]+$/u,'');
  if (!result) return 'Canva 디자인';
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(result) ? 'Canva '+result : result;
}

async function download(url,fetchImpl,signal) {
  for (let hop=0;hop<=4;hop++) {
    const response=await fetchImpl(url.href,{redirect:'manual',credentials:'omit',referrerPolicy:'no-referrer',signal});
    if ([301,302,303,307,308].includes(response.status)) {
      await response.body?.cancel();
      const location=response.headers.get('location');
      if (!location) throw new InputError('Canva 다운로드의 이동 주소를 확인할 수 없습니다.');
      url=exportUrl(location,url);
      continue;
    }
    if (!response.ok || response.status!==200 || !response.body) {
      await response.body?.cancel();
      throw new InputError('Canva에서 파일을 받을 수 없습니다. 다시 내보내 주세요.');
    }
    return response;
  }
  throw new InputError('Canva 다운로드 주소의 이동 횟수가 너무 많습니다.');
}

// Only the trusted export tool may supply this descriptor. Signed URLs are consumed here,
// never saved in task history or sent to a model. Failed multi-page exports leave no files behind.
export async function materializeCanvaExport(descriptor,{fetchImpl=fetch,maxBytes=MAX_UPLOAD_BYTES,stableIds}={}) {
  const format=descriptor?.format==='jpeg'?'jpg':descriptor?.format;
  if (!formats.has(format)) throw new InputError('이 Canva 내보내기 형식을 저장할 수 없습니다.');
  if (!Array.isArray(descriptor.urls) || !descriptor.urls.length || descriptor.urls.length>12) {
    throw new InputError('Canva 결과는 한 요청에 1~12개 파일로 받을 수 있습니다. 페이지 범위를 지정해 주세요.');
  }
  const urls=descriptor.urls.map(value=>exportUrl(value));
  const name=baseName(descriptor.title);
  const artifacts=[];
  const timeout=AbortSignal.timeout(120000);
  let remaining=maxBytes;
  try {
    for (const [index,url] of urls.entries()) {
      const filename=name+(urls.length>1 ? ' - '+(index+1) : '')+'.'+format;
      const slot=stableIds?.[index];
      const saved=slot && await recoverArtifact(slot,filename);
      if (saved) {
        if (saved.size>remaining) throw new InputError('Canva 결과 파일의 총 용량이 저장 한도를 넘습니다.');
        artifacts.push(saved);remaining-=saved.size;
        continue;
      }
      const response=await download(url,fetchImpl,timeout);
      const size=Number(response.headers.get('content-length'));
      if (size>remaining) {await response.body.cancel();throw new InputError('Canva 결과 파일의 총 용량이 저장 한도를 넘습니다. 페이지를 나누어 주세요.');}
      const entry=await saveExportStream(filename,response.body,remaining,head=>{
        if (!matchesSignature(format,head)) throw signatureError();
      },slot);
      artifacts.push(entry);
      remaining-=entry.size;
    }
    return artifacts;
  } catch (error) {
    if (!stableIds) await discardArtifacts(artifacts);
    if (error instanceof InputError) throw error;
    throw new InputError('Canva 내보내기 파일을 저장하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.');
  }
}
