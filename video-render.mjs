import { parse } from '@babel/parser';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { InputError } from './store.mjs';

const run = promisify(execFile);
const supportedFps = new Set([24, 25, 30, 50, 60]);

export const videoTsxRules = [
  '영상 원본은 작업실의 선언형 TSX입니다. export default () => (<Video width={1280} height={720} fps={30}><Scene seconds={3} background="#142B42"><Rect x={50} y={64} width={24} height={1} color="#86E7AD"/><Text x={50} y={45} size={70} color="#FFFFFF" weight="bold" motion="rise" enter={0.5}>봄의 시작</Text></Scene></Video>); 형식으로 작성하세요.',
  'import, JavaScript 연산·함수 호출·변수·반복문·HTML·Remotion API는 사용하지 않습니다. 모든 속성은 문자열 또는 숫자 리터럴입니다. Video 직속 Scene은 순서대로 이어집니다. width, height는 160~1920 사이의 짝수 픽셀로 총 1920×1080 이하입니다. fps는 24,25,30,50,60 중 하나. 가로 1280×720, 세로 720×1280을 기본으로 사용하세요.',
  'Scene seconds는 초, background는 #RRGGBB입니다. 장면당 Text, Rect, Circle을 원하는 순서로 겹쳐 그립니다. 각 요소의 x,y는 화면 너비·높이의 백분율 중심 좌표(0~100)입니다. Rect width,height도 해당 축 백분율이고 Circle diameter는 짧은 변의 백분율입니다. 색상은 color="#RRGGBB".',
  'Text에는 실제 화면 문구를 넣으세요. size는 픽셀, weight는 "normal" 또는 "bold", align은 "center","left","right". 각 요소에 motion="none|rise|slide|fade", enter={0.5} (진입 초), at={0} (장면 내 출현 초), until={2} (장면 내 사라질 초)를 선택할 수 있습니다. rise는 아래에서 위로, slide는 왼쪽에서 오른쪽으로 나타납니다.',
  '사용 가능한 가이드 스크린샷 ID가 제공되면 <Image asset="joo-step-1" x={50} y={52} width={80} height={56}/>로 넣으세요. 고유 ID만 허용되며 width,height는 화면에 맞출 상자의 백분율입니다. 원본 비율이 유지됩니다. URL이나 파일 경로는 넣지 마세요.',
  '요청에 맞는 시간, 색상, 장면별 레이아웃과 한글 문구를 작성하세요. 각 화면에 읽을 수 있는 양만 넣고 문구가 길면 줄바꿈이나 별도 장면으로 나누세요. 전체 0.1~180초, 최대 60장면. 소리가 필요한 경우 현재 장면 렌더러가 무음 영상을 만든다는 점을 알려 주세요.',
].join('\n');

function invalid(message) {
  throw new InputError('영상 TSX를 확인해 주세요. ' + message);
}

function readProps(element, allowed) {
  const props = Object.create(null);
  for (const attribute of element.openingElement.attributes) {
    const name = attribute.name?.name;
    if (attribute.type !== 'JSXAttribute' || !allowed.includes(name) || Object.hasOwn(props, name)) invalid('지원하지 않거나 중복된 속성이 있습니다.');
    const node = attribute.value?.type === 'JSXExpressionContainer' ? attribute.value.expression : attribute.value;
    if (node?.type !== 'NumericLiteral' && node?.type !== 'StringLiteral') invalid('속성에는 숫자나 문자열 리터럴을 사용하세요.');
    props[name] = node.value;
  }
  return props;
}

function number(value, fallback, min, max, label) {
  const raw = value ?? fallback;
  if (typeof raw === 'string' && !/^\d+(?:\.\d+)?$/.test(raw)) invalid(label + '에 숫자가 필요합니다.');
  const result = Number(raw);
  if (!Number.isFinite(result) || result < min || result > max) invalid(label + ' 범위는 ' + min + '부터 ' + max + '까지입니다.');
  return result;
}

function color(value, fallback) {
  const hex = value ?? fallback;
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) invalid('색상은 #RRGGBB로 지정하세요.');
  return hex.toUpperCase();
}

function option(value, fallback, choices) {
  const result = value ?? fallback;
  if (!choices.includes(result)) invalid('허용되는 값은 ' + choices.join(', ') + '입니다.');
  return result;
}

function nameOf(node) {
  return node?.type === 'JSXElement' && node.openingElement.name.type === 'JSXIdentifier' ? node.openingElement.name.name : '';
}

function children(node) {
  return node.children.filter(child => !(child.type === 'JSXText' && !child.value.trim()) &&
    !(child.type === 'JSXExpressionContainer' && child.expression.type === 'JSXEmptyExpression'));
}

function textOf(node) {
  const value = node.children.map(child => {
    if (child.type === 'JSXText') return child.value;
    if (child.type === 'JSXExpressionContainer' && child.expression.type === 'StringLiteral') return child.expression.value;
    invalid('Text 안에는 화면에 표시할 문구만 넣어 주세요.');
  }).join('').trim().replace(/[ \t]*\r?\n[ \t]*/g, '\n');
  if (!value || value.length > 1200 || /[\0-\x08\x0b-\x1f\x7f]/.test(value)) invalid('문구는 1~1200자로 작성하세요.');
  return value;
}

function readLayer(node, seconds) {
  const kind = nameOf(node);
  const common = ['x','y','color','motion','enter','at','until'];
  const specs = {Text:['size','weight','align'], Rect:['width','height'], Circle:['diameter'], Image:['asset','width','height']};
  if (!Object.hasOwn(specs,kind)) invalid('장면 안에는 Text, Rect, Circle, Image를 넣어 주세요.');
  const p = readProps(node,[...common,...specs[kind]]);
  const layer = {
    kind, x:number(p.x,50,0,100,'x'), y:number(p.y,50,0,100,'y'), color:color(p.color,'#FFFFFF'),
    motion:option(p.motion,'none',['none','fade','rise','slide']), enter:number(p.enter,0.5,0,180,'진입 시간'),
    at:number(p.at,0,0,seconds,'시작 시간'), until:number(p.until,seconds,0,seconds,'종료 시간'),
  };
  if (layer.until <= layer.at) invalid('요소 종료 시간은 시작 시간 뒤여야 합니다.');
  if (kind === 'Text') return {...layer,text:textOf(node),size:number(p.size,60,6,360,'글자 크기'),
    weight:option(p.weight,'normal',['normal','bold']),align:option(p.align,'center',['left','center','right'])};
  if (children(node).length) invalid('도형 안에는 다른 요소를 넣을 수 없습니다.');
  if (kind === 'Image') {
    if (typeof p.asset !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(p.asset)) invalid('Image에는 제공된 asset ID가 필요합니다.');
    return {...layer,asset:p.asset,width:number(p.width,90,0.1,200,'이미지 너비'),height:number(p.height,75,0.1,200,'이미지 높이')};
  }
  if (kind === 'Circle') return {...layer,diameter:number(p.diameter,15,0.1,200,'지름')};
  return {...layer,width:number(p.width,20,0.1,200,'도형 너비'),height:number(p.height,8,0.1,200,'도형 높이')};
}

// Parse only the literal scene tree. Generated JS, hooks, imports and component code are never evaluated.
export function parseVideoTsx(source) {
  if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > 128 * 1024) invalid('소스 크기를 확인하세요.');
  let ast;
  try { ast = parse(source, {sourceType:'module', plugins:['typescript','jsx']}); }
  catch (error) {
    const location = error.loc;
    invalid(location ? 'TSX 문법을 확인하세요 (' + location.line + '행 ' + (location.column + 1) + '열).' : 'TSX 문법을 확인하세요.');
  }
  const statements = ast.program.body.filter(node => node.type !== 'EmptyStatement');
  if (statements.length !== 1 || statements[0].type !== 'ExportDefaultDeclaration') invalid('하나의 default 컴포넌트를 작성하세요.');
  let root = statements[0].declaration;
  if (['ArrowFunctionExpression','FunctionDeclaration','FunctionExpression'].includes(root.type)) {
    if (root.async || root.generator || root.params.length) invalid('컴포넌트에는 매개변수가 필요하지 않습니다.');
    root = root.body;
    if (root.type === 'BlockStatement') {
      if (root.body.length !== 1 || root.body[0].type !== 'ReturnStatement') invalid('컴포넌트는 Video 요소만 반환해야 합니다.');
      root = root.body[0].argument;
    }
  }
  if (nameOf(root) !== 'Video') invalid('최상위 Video 요소가 필요합니다.');
  const p = readProps(root,['width','height','fps']);
  const width = number(p.width,1280,160,1920,'너비'), height = number(p.height,720,160,1920,'높이');
  const fps = number(p.fps,30,24,60,'프레임률');
  if (width % 2 || height % 2 || width * height > 1920 * 1080 || !supportedFps.has(fps)) invalid('해상도 또는 프레임률을 확인하세요.');
  const nodes = children(root);
  if (!nodes.length || nodes.length > 60) invalid('1~60개의 장면을 넣어 주세요.');
  let frames = 0;
  const scenes = nodes.map(node => {
    if (nameOf(node) !== 'Scene') invalid('Video 바로 아래에는 Scene만 들어갑니다.');
    const props = readProps(node,['seconds','background']);
    const seconds = number(props.seconds,3,0.1,180,'장면 길이');
    const layerNodes = children(node);
    if (layerNodes.length > 40) invalid('한 장면에는 최대 40개 요소를 쓸 수 있습니다.');
    const start = frames;
    frames += Math.round(seconds * fps);
    return {start,frames:frames-start,background:color(props.background,'#142B42'),layers:layerNodes.map(layer=>readLayer(layer,seconds))};
  });
  if (frames > 180 * fps) invalid('전체 영상은 180초까지 만들 수 있습니다.');
  const assets = [...new Set(scenes.flatMap(scene => scene.layers.filter(layer => layer.kind === 'Image').map(layer => layer.asset)))];
  if (assets.length > 30) invalid('가이드 이미지는 30개까지 사용할 수 있습니다.');
  return {width,height,fps,frames,duration:frames/fps,scenes,assets};
}

function assTime(seconds) {
  // Round down to the centisecond so an event starts on the requested frame or earlier by <1 frame.
  const cs = Math.floor(seconds * 100 + 0.00001);
  return Math.floor(cs / 360000) + ':' + String(Math.floor(cs / 6000) % 60).padStart(2,'0') + ':' +
    String(Math.floor(cs / 100) % 60).padStart(2,'0') + '.' + String(cs % 100).padStart(2,'0');
}

function assColor(hex) {
  return '&H' + hex.slice(5,7) + hex.slice(3,5) + hex.slice(1,3) + '&';
}

function assLiteral(value) {
  // U+2060 prevents an authored backslash from introducing an ASS command while preserving its glyph.
  return value.replaceAll('\\','\\\u2060').replaceAll('{','\\{').replaceAll('}','\\}').replaceAll('\n','\\N');
}

function drawing(layer, width, height) {
  if (layer.kind === 'Rect') {
    const w = Math.max(1,Math.round(width * layer.width / 100));
    const h = Math.max(1,Math.round(height * layer.height / 100));
    return {w,h,path:'m 0 0 l ' + w + ' 0 ' + w + ' ' + h + ' 0 ' + h + ' 0 0'};
  }
  const r = Math.max(1,Math.round(Math.min(width,height) * layer.diameter / 200));
  const c = Math.round(0.552285 * r);
  const a = r - c, b = r + c, d = 2 * r;
  return {w:d,h:d,path:'m ' + r + ' 0 b ' + b + ' 0 ' + d + ' ' + a + ' ' + d + ' ' + r +
    ' ' + d + ' ' + b + ' ' + b + ' ' + d + ' ' + r + ' ' + d + ' ' + a + ' ' + d +
    ' 0 ' + b + ' 0 ' + r + ' 0 ' + a + ' ' + a + ' 0 ' + r + ' 0'};
}

function assScript(layers, spec) {
  const {width,height} = spec;
  const font = process.platform === 'darwin' ? 'Apple SD Gothic Neo' : process.platform === 'win32' ? 'Malgun Gothic' : 'Noto Sans CJK KR';
  const lines = ['[Script Info]','ScriptType: v4.00+','PlayResX: '+width,'PlayResY: '+height,'ScaledBorderAndShadow: yes','WrapStyle: 2',
    '[V4+ Styles]','Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,' + font + ',48,&H00FFFFFF,&H00FFFFFF,&H0,&H0,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1',
    '[Events]','Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'];
  for (const [index,layer] of layers.entries()) {
    let x = Math.round(width * layer.x / 100), y = Math.round(height * layer.y / 100);
    let body, align = 5;
    if (layer.kind === 'Text') {
      align = {left:4,center:5,right:6}[layer.align];
      body = '\\fs' + layer.size + '\\b' + (layer.weight === 'bold' ? 1 : 0) + '}' + assLiteral(layer.text);
    } else {
      const {w,h,path} = drawing(layer,width,height);
      x -= Math.round(w/2); y -= Math.round(h/2); align = 7;
      body = '\\p1}' + path + '{\\p0}';
    }
    const ms = Math.round(1000 * Math.min(layer.enter,layer.until-layer.at));
    const dx = layer.motion === 'slide' ? Math.round(width * 0.075) : 0;
    const dy = layer.motion === 'rise' ? Math.round(height * 0.075) : 0;
    const position = ms && (dx || dy) ? '\\move(' + [x-dx,y+dy,x,y,0,ms].join(',') + ')' : '\\pos(' + x + ',' + y + ')';
    const fade = ms && layer.motion !== 'none' ? '\\fad(' + ms + ',0)' : '';
    lines.push('Dialogue: ' + index + ',' + assTime(layer.at) + ',' + assTime(layer.until) + ',Default,,0,0,0,,{\\an' +
      align + position + fade + '\\1c' + assColor(layer.color) + body);
  }
  return lines.join('\n') + '\n';
}

function imageFormat(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 8 * 1024 * 1024) invalid('이미지는 8 MiB 이하의 PNG, JPEG, WebP가 필요합니다.');
  if (bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return {ext:'png',codec:'png'};
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return {ext:'jpg',codec:'mjpeg'};
  if (bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP') return {ext:'webp',codec:'webp'};
  invalid('지원하는 가이드 이미지 형식은 PNG, JPEG, WebP입니다.');
}

async function renderScene(scene, spec, dir, index, assets) {
  const {width,height,fps} = spec;
  const args = ['-hide_banner','-loglevel','error','-nostdin','-filter_complex_threads','2','-f','lavfi','-i',
    'color=c=0x' + scene.background.slice(1) + ':s=' + width + 'x' + height + ':r=' + fps];
  const filters = [];
  let previous = '0:v', images = 0, drawings = [];
  const appendFilter = filter => {
    const output = 'v' + filters.length;
    filters.push('[' + previous + ']' + filter + '[' + output + ']');
    previous = output;
  };
  async function flushDrawings() {
    if (!drawings.length) return;
    const name = 'scene-' + index + '-drawing-' + filters.length + '.ass';
    await writeFile(join(dir,name), assScript(drawings,spec));
    appendFilter('ass=filename=' + name);
    drawings = [];
  }
  for (const layer of scene.layers) {
    if (layer.kind !== 'Image') { drawings.push(layer); continue; }
    await flushDrawings();
    const asset = assets.get(layer.asset);
    if (!asset) invalid('사용할 수 없는 가이드 이미지입니다 (‘' + layer.asset + '’).');
    const input = ++images;
    if (input > 8) invalid('한 장면에는 이미지를 8개까지 넣을 수 있습니다.');
    args.push('-protocol_whitelist','file','-max_pixels','16000000','-f','image2','-framerate',String(fps),
      '-c:v',asset.codec,'-i',asset.file);
    const w = Math.max(2,Math.round(width * layer.width / 200) * 2);
    const h = Math.max(2,Math.round(height * layer.height / 200) * 2);
    const fadeTime = Math.min(layer.enter,layer.until-layer.at);
    const animated = layer.motion !== 'none' && fadeTime > 0;
    let imageFilter = 'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,format=rgba';
    if (animated) imageFilter += ',loop=loop=-1:size=1:start=0,setpts=N/(' + fps + '*TB),fade=t=in:st=' + layer.at + ':d=' + fadeTime + ':alpha=1';
    const imageLabel = 'image' + input;
    filters.push('[' + input + ':v]' + imageFilter + '[' + imageLabel + ']');
    let x = Math.round(width * layer.x / 100) + '-w/2', y = Math.round(height * layer.y / 100) + '-h/2';
    const fraction = '(1-clip((t-' + layer.at + ')/' + (fadeTime || 1) + ',0,1))';
    if (animated && layer.motion === 'slide') x += '-' + width * 0.075 + '*' + fraction;
    if (animated && layer.motion === 'rise') y += '+' + height * 0.075 + '*' + fraction;
    appendFilter('[' + imageLabel + "]overlay=x='" + x + "':y='" + y + "':enable='gte(t," + layer.at + ')*lt(t,' + layer.until + ")'");
  }
  await flushDrawings();
  if (filters.length) args.push('-filter_complex',filters.join(';'),'-map','[' + previous + ']');
  else args.push('-map','0:v');
  args.push('-frames:v',String(scene.frames),'-an','-c:v','libx264','-preset','veryfast','-crf','20','-threads','2',
    '-pix_fmt','yuv420p','-video_track_timescale',String(fps*1000),'-f','mp4','scene-' + index + '.mp4');
  await ffmpeg(args,dir);
}

async function ffmpeg(args,cwd) {
  try {
    await run('ffmpeg', args, {cwd, timeout:180_000, killSignal:'SIGKILL', maxBuffer:512*1024, windowsHide:true});
  } catch (error) {
    if (error.code === 'ENOENT') throw new InputError('MP4를 만들려면 FFmpeg를 설치해 주세요.');
    if (/No such filter.*ass|Unknown encoder.*libx264/i.test(error.stderr || '')) throw new InputError('자막(libass)과 H.264(libx264)를 지원하는 FFmpeg가 필요합니다.');
    if (error.killed) throw new InputError('영상 렌더링 시간이 초과됐습니다. 길이나 해상도를 줄여 주세요.');
    throw new InputError('영상 프레임을 MP4로 인코딩하지 못했습니다. 이미지와 장면 설정을 확인해 주세요.');
  }
}

export async function renderTsxVideo({source, outputPath, images = {}}) {
  if (typeof outputPath !== 'string' || !outputPath) throw new InputError('MP4 출력 경로가 필요합니다.');
  const spec = parseVideoTsx(source);
  const dir = await mkdtemp(join(tmpdir(),'workspace-video-'));
  try {
    const assets = new Map();
    for (const layer of spec.scenes.flatMap(scene=>scene.layers)) {
      if (layer.kind !== 'Image' || assets.has(layer.asset)) continue;
      if (assets.size >= 30 || !Object.hasOwn(images,layer.asset)) invalid('가이드 이미지를 불러올 수 없습니다 (‘' + layer.asset + '’).');
      const bytes = images[layer.asset];
      const {ext,codec} = imageFormat(bytes);
      const file = 'asset-' + assets.size + '.' + ext;
      await writeFile(join(dir,file),bytes,{flag:'wx'});
      assets.set(layer.asset,{file,codec});
    }
    for (const [index,scene] of spec.scenes.entries()) await renderScene(scene,spec,dir,index,assets);
    const entries = spec.scenes.map((_,i)=>"file 'scene-" + i + ".mp4'").join('\n') + '\n';
    await writeFile(join(dir,'timeline.txt'),entries);
    await ffmpeg(['-hide_banner','-loglevel','error','-nostdin','-n','-protocol_whitelist','file',
      '-f','concat','-safe','1','-i','timeline.txt','-map','0:v:0','-c','copy','-movflags','+faststart','-f','mp4',resolve(outputPath)],dir);
    return {width:spec.width,height:spec.height,fps:spec.fps,duration:spec.duration};
  } finally { await rm(dir,{recursive:true,force:true}); }
}

if (import.meta.main) {
  const [, , input, output] = process.argv;
  if (!input || !output) { console.error('사용법: node video-render.mjs 입력.tsx 출력.mp4'); process.exitCode = 2; }
  else {
    try { console.log(JSON.stringify(await renderTsxVideo({source:await readFile(input,'utf8'), outputPath:output}))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
