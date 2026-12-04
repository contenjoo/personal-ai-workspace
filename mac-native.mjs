import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {access,chmod,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {homedir,release} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {InputError} from './store.mjs';

const exec = promisify(execFile);
const source = fileURLToPath(new URL('./native/mac-control.swift',import.meta.url));
const identifier = 'kr.learntoday.workspace.mac-control';
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${identifier}</string>
<key>CFBundleExecutable</key><string>mac-control</string>
<key>CFBundleName</key><string>작업실 Mac 조작</string>
<key>CFBundleDisplayName</key><string>작업실 Mac 조작</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
<key>NSScreenCaptureUsageDescription</key><string>선택한 창의 화면을 작업실 대화에 표시합니다.</string>
<key>NSAccessibilityUsageDescription</key><string>선택한 창의 버튼을 읽고 요청한 작업을 수행합니다.</string>
</dict></plist>`;
export function createMacNative({directory=process.env.GYEOT_HOME || join(homedir(),'.gyeot')}={}) {
  const supported = process.platform==='darwin' && parseInt(release(),10)>=23 && ['arm64','x64'].includes(process.arch);
  const base = join(directory,'native');
  const desktop=process.env.WORKSPACE_DESKTOP==='1';
  const app=desktop ? fileURLToPath(new URL('../../Helpers/Workspace Mac Control.app',import.meta.url)) : join(base,'Workspace Mac Control.app');
  const binary = join(app,'Contents','MacOS','mac-control');
  let ready;
  async function build() {
    if (!supported) throw new InputError('Mac 조작은 macOS 14 이상에서 사용할 수 있습니다.');
    if (desktop) {
      try {await access(binary,constants.X_OK);return;}
      catch {throw new InputError('설치된 앱에서 Mac 제어 도우미를 찾을 수 없습니다. 설치 파일에서 앱을 다시 복사해 주세요.');}
    }
    const version = createHash('sha256').update(await readFile(source)).update(plist).update(process.arch).digest('hex');
    const stamp=join(base,'mac-control.version');
    if ((await readFile(stamp,'utf8').catch(()=>''))===version && await access(binary).then(()=>true,()=>false)) return;
    await mkdir(base,{recursive:true,mode:0o700});
    const staging=await mkdtemp(join(base,'.build-'));
    const contents=join(staging,'Workspace Mac Control.app','Contents');
    await mkdir(join(contents,'MacOS'),{recursive:true,mode:0o700});
    try {
      await writeFile(join(contents,'Info.plist'),plist);
      try {
        const arch=process.arch==='x64'?'x86_64':'arm64';
        await exec('/usr/bin/xcrun',['swiftc','-O','-parse-as-library','-target',arch+'-apple-macos14.0',source,'-o',join(contents,'MacOS','mac-control')],{timeout:120000,maxBuffer:2*1024*1024});
        await exec('/usr/bin/codesign',['--force','--sign','-','--identifier',identifier,join(staging,'Workspace Mac Control.app')],{timeout:15000});
      } catch { throw new InputError('Mac 제어 도우미를 빌드하지 못했습니다. Xcode 명령줄 개발자 도구 설치 상태를 확인해 주세요.'); }
      // Keep one stable bundle path for the macOS privacy settings. Replace each signed component
      // by rename so a running capture never sees a partially written executable.
      const destination=join(app,'Contents');
      await mkdir(join(destination,'MacOS'),{recursive:true,mode:0o700});
      await mkdir(join(destination,'_CodeSignature'),{recursive:true,mode:0o700});
      await rename(join(contents,'Info.plist'),join(destination,'Info.plist'));
      await rename(join(contents,'_CodeSignature','CodeResources'),join(destination,'_CodeSignature','CodeResources'));
      await rename(join(contents,'MacOS','mac-control'),binary);
      await chmod(binary,0o700);
      await writeFile(join(staging,'version'),version,{mode:0o600});
      await rename(join(staging,'version'),stamp);
    } finally { await rm(staging,{recursive:true,force:true}); }
  }
  async function run(command, fields={}) {
    try { await (ready ||= build()); }
    catch(error) {ready=null;throw error;}
    const value=await new Promise((resolve,reject)=>{
      const proc=execFile(binary,[],{timeout:command==='permissions'?45000:12000,maxBuffer:5*1024*1024,encoding:'utf8'},(error,stdout)=>{
        let result;
        try {result=JSON.parse(stdout);} catch { /* No private traces are exposed. */ }
        if (result?.error || error || !result) return reject(new InputError(result?.error || 'Mac 창 도우미가 응답하지 않았습니다. 창과 권한을 확인해 주세요.'));
        resolve(result);
      });
      proc.stdin.on('error',()=>{});
      proc.stdin.end(JSON.stringify({command,...fields}));
    });
    return value;
  }
  return {supported,helperPath:app,run};
}
