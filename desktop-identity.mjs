import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {link,mkdir,open,unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';
import manifest from './package.json' with {type:'json'};

const challengeFormat=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

async function readKey(path) {
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const stat=await file.stat();
    if (!stat.isFile() || stat.size!==64 || (process.platform!=='win32' && (stat.mode & 0o077)!==0)) throw Error('작업실 식별 키를 확인할 수 없습니다.');
    const key=await file.readFile('ascii');
    if (!/^[a-f\d]{64}$/.test(key)) throw Error('작업실 식별 키 형식 오류');
    return key;
  } finally {await file.close();}
}

async function getKey(path) {
  try {return await readKey(path);} catch (error) {if (error.code!=='ENOENT') throw error;}
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  const temp=path+'.'+randomUUID();
  const file=await open(temp,'wx',0o600);
  try {
    try {await file.writeFile(randomBytes(32).toString('hex'),'ascii');} finally {await file.close();}
    try {await link(temp,path);} catch (error) {if (error.code!=='EEXIST') throw error;}
  } finally {await unlink(temp);}
  return readKey(path);
}

export async function desktopIdentity(challenge,home=process.env.GYEOT_HOME || join(homedir(),'.gyeot')) {
  const identity={app:manifest.name,protocol:1,version:manifest.version};
  if (process.env.WORKSPACE_BACKGROUND_INSTANCE) identity.instance=process.env.WORKSPACE_BACKGROUND_INSTANCE;
  if (challenge==null) return identity;
  if (!challengeFormat.test(challenge)) return null;
  const key=await getKey(join(home,'desktop-identity.key'));
  return {...identity,proof:createHmac('sha256',key).update(challenge,'ascii').digest('hex')};
}

export function watchDesktopParent(stop) {
  const expected=Number(process.env.WORKSPACE_DESKTOP_PARENT_PID);
  if (!Number.isSafeInteger(expected) || expected<=1) return;
  const timer=setInterval(()=>{if(process.ppid!==expected) stop();},1500);
  timer.unref();
  process.stdin.once('end',stop);
  process.stdin.resume();
  process.stdin.unref?.();
}
