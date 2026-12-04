import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { access, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {appRoot,desktopSkillsRoot,projectSkillsRoot} from './skills-paths.mjs';
import { createSkillCatalog } from './skills-catalog.mjs';
import { InputError } from './store.mjs';

const defaultCli = join(appRoot, 'node_modules', 'skills', 'bin', 'cli.mjs');
const inflight = new Map();
const emptyLock = () => ({skills:{},version:2});
const validRepo = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i;
const validSkill = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function coordinates(input) {
  const repository = typeof input?.repository === 'string'
    ? input.repository.trim().replace(/^https:\/\/github\.com\//i,'').replace(/\/$/,'').replace(/\.git$/i,'').toLowerCase() : '';
  const skill = typeof input?.skill === 'string' ? input.skill.trim() : '';
  if (!validRepo.test(repository) || ['.','..'].includes(repository.split('/')[1]) ||
      !validSkill.test(skill) || ['constructor','prototype','__proto__'].includes(skill)) {
    throw new InputError('공개 GitHub 저장소(owner/repo)와 정확한 스킬 이름을 입력해 주세요.');
  }
  return {repository, skill};
}

function verifyLock(lock) {
  if (!plainObject(lock) || ![1,2].includes(lock.version) || !plainObject(lock.skills)) {
    throw new InputError('skills-lock.json 형식을 확인한 후 다시 시도해 주세요.');
  }
  return lock;
}

function safeDirectory(path) {
  mkdirSync(path,{recursive:true,mode:0o700});
  if (!lstatSync(path).isDirectory()) throw new InputError('작업실의 스킬 설치 폴더를 사용할 수 없습니다.');
}

function localLock(root) {
  const file = join(root, 'skills-lock.json');
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error();
    return verifyLock(JSON.parse(readFileSync(file,'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return emptyLock();
    throw new InputError('기존 skills-lock.json을 읽을 수 없습니다. 파일을 확인해 주세요.');
  }
}

function alreadyInstalled(root, lock, repository, skill, bundledRoot) {
  if (existsSync(join(bundledRoot, 'skills', skill))) throw new InputError('기본 스킬과 같은 이름입니다. 다른 스킬을 선택해 주세요.');
  const existing = Object.hasOwn(lock.skills,skill) ? lock.skills[skill] : undefined;
  if (existing && (existing.sourceType !== 'github' || existing.source?.toLowerCase() !== repository)) {
    throw new InputError('다른 출처의 스킬이 같은 이름을 사용하고 있습니다.');
  }
  const dir = join(root,'.agents','skills',skill);
  const stat = lstatSync(dir,{throwIfNoEntry:false});
  if (!stat) return false;
  if (!stat.isDirectory() || !existing || !lstatSync(join(dir,'SKILL.md'),{throwIfNoEntry:false})?.isFile()) {
    throw new InputError('같은 이름의 로컬 스킬이 있습니다. 기존 파일을 먼저 확인해 주세요.');
  }
  return true;
}

function addWithCli(cliPath, stage, repository, skill) {
  const home = join(stage,'.cli-home');
  const environment = { HOME:home, USERPROFILE:home, GH_CONFIG_DIR:join(home,'gh'),
    XDG_CONFIG_HOME:join(home,'config'), XDG_CACHE_HOME:join(home,'cache'), GIT_TERMINAL_PROMPT:'0',
    GIT_CONFIG_GLOBAL:process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM:'1',
    GIT_CEILING_DIRECTORIES:dirname(stage), GIT_ALLOW_PROTOCOL:'https', GH_PROMPT_DISABLED:'1',
    CI:'1' };
  for (const name of ['PATH','LANG','SystemRoot','TEMP','TMP','TMPDIR','PATHEXT','NODE_EXTRA_CA_CERTS']) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  const args = [cliPath,'add','https://github.com/' + repository,'--skill',skill,'--agent','universal','--yes'];
  return new Promise((resolve,reject) => {
    const child = spawn(process.execPath,args,{cwd:stage,env:environment,shell:false,stdio:'ignore',
      detached:process.platform !== 'win32',windowsHide:true});
    const timer = setTimeout(() => {
      try { if (process.platform === 'win32') child.kill(); else process.kill(-child.pid,'SIGKILL'); } catch {}
    },100_000);
    child.once('error', error => {clearTimeout(timer);reject(error);});
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new InputError('Vercel Skills가 설치를 마치지 못했습니다. 공개 저장소, 스킬 이름과 네트워크를 확인해 주세요.'));
    });
  });
}

async function validateTree(directory) {
  const base = await realpath(directory);
  let count = 0, size = 0;
  async function walk(folder) {
    for (const item of await readdir(folder,{withFileTypes:true})) {
      if (++count > 1000) throw new InputError('스킬 패키지의 파일 수가 너무 많습니다.');
      const path = join(folder,item.name);
      if (item.isDirectory()) { await walk(path); continue; }
      if (item.isSymbolicLink()) {
        const target = relative(base, await realpath(path));
        if (isAbsolute(await readlink(path)) || isAbsolute(target) || target === '..' || target.startsWith('..'+sep)) {
          throw new InputError('스킬 폴더 밖의 파일을 가리키는 설치 자료가 있습니다.');
        }
        continue;
      }
      if (!item.isFile()) throw new InputError('지원하지 않는 파일 형식이 포함된 스킬입니다.');
      size += (await lstat(path)).size;
      if (size > 25 * 1024 * 1024) throw new InputError('스킬 패키지는 25 MiB까지 설치할 수 있습니다.');
    }
  }
  await walk(base);
}

function commit(root, stage, repository, skill, entry, bundledRoot) {
  const agents = join(root,'.agents');
  safeDirectory(agents);
  const skills = join(agents,'skills');
  safeDirectory(skills);
  const guard = join(agents,'.skills-install.sqlite');
  const guardStat = lstatSync(guard,{throwIfNoEntry:false});
  if (guardStat && !guardStat.isFile()) throw new InputError('스킬 설치 잠금을 사용할 수 없습니다.');
  const db = new DatabaseSync(guard);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    const lock = localLock(root);
    if (alreadyInstalled(root,lock,repository,skill,bundledRoot)) return skill;
    // Publish the lock first. An interrupted installation is recoverable as a missing locked skill.
    const tempLock = join(stage,'lock-' + randomUUID() + '.json');
    writeFileSync(tempLock, JSON.stringify({...lock,skills:{...lock.skills,[skill]:entry}},null,2) + '\n',
      {flag:'wx',mode:0o600});
    renameSync(tempLock, join(root,'skills-lock.json'));
    renameSync(join(stage,'.agents','skills',skill), join(skills,skill));
    return skill;
  } finally { db.close(); }
}

// Only the existing source app can initiate this one-time copy. Never search user folders for skills.
export async function importDesktopSkills({root=appRoot,destination=desktopSkillsRoot()}={}) {
  const source=await realpath(root);
  const {skills}=localLock(source);
  const result={imported:[],existing:[],skipped:[]};
  for (const [id,entry] of Object.entries(skills)) {
    let stage;
    try {
      const {repository,skill}=coordinates({repository:entry?.source,skill:id});
      if (entry?.sourceType!=='github' || !/^[a-f0-9]{64}$/.test(entry.computedHash)) throw new InputError('설치 기록의 출처를 확인할 수 없습니다.');
      const directory=join(source,'.agents','skills',skill);
      if (await realpath(directory)!==directory) throw new InputError('원본 스킬 폴더가 링크입니다.');
      await validateTree(directory);
      safeDirectory(destination);
      const base=await realpath(destination);
      if (alreadyInstalled(base,localLock(base),repository,skill,source)) { result.existing.push(skill); continue; }
      stage=await mkdtemp(join(base,'.skill-staging-'));
      const copied=join(stage,'.agents','skills',skill);
      await mkdir(dirname(copied),{recursive:true,mode:0o700});
      await cp(directory,copied,{recursive:true,verbatimSymlinks:true,force:false,errorOnExist:true});
      await validateTree(copied);
      const [loaded]=await createSkillCatalog({root:stage}).load([skill]);
      if (loaded.source!=='project') throw new InputError('복사한 스킬 지침을 읽을 수 없습니다.');
      commit(base,stage,repository,skill,entry,source);
      result.imported.push(skill);
    } catch (error) {
      result.skipped.push({id,reason:error.message});
    } finally {
      if (stage) await rm(stage,{recursive:true,force:true});
    }
  }
  return result;
}

export function createSkillInstaller({root=appRoot,projectRoot=projectSkillsRoot(root),cliPath=defaultCli} = {}) {
  async function install(input) {
    const {repository,skill} = coordinates(input);
    if (root!==projectRoot) safeDirectory(projectRoot);
    const base = realpathSync(projectRoot);
    const key = JSON.stringify([base,repository,skill]);
    if (inflight.has(key)) return inflight.get(key);
    const operation = (async () => {
      safeDirectory(join(base,'.agents'));
      safeDirectory(join(base,'.agents','skills'));
      if (alreadyInstalled(base,localLock(base),repository,skill,root)) return skill;
      try { await access(cliPath,constants.R_OK); } catch { throw new InputError('작업실 폴더에서 npm ci로 Vercel Skills를 설치해 주세요.'); }
      const stage = await mkdtemp(join(base,'.skill-staging-'));
      try {
        await mkdir(join(stage,'.cli-home'),{mode:0o700});
        await addWithCli(cliPath,stage,repository,skill);
        const directory = join(stage,'.agents','skills',skill);
        if (!existsSync(directory) || !lstatSync(directory).isDirectory()) throw new InputError('저장소에서 해당 스킬을 찾을 수 없습니다.');
        await validateTree(directory);
        const stagedLock = verifyLock(JSON.parse(await readFile(join(stage,'skills-lock.json'),'utf8')));
        const entry = Object.hasOwn(stagedLock.skills,skill) && stagedLock.skills[skill];
        if (entry?.sourceType !== 'github' || entry.source?.toLowerCase() !== repository || !/^[a-f0-9]{64}$/.test(entry.computedHash)) {
          throw new InputError('공식 CLI에서 설치한 스킬의 출처를 확인할 수 없습니다.');
        }
        const [loaded] = await createSkillCatalog({root:stage}).load([skill]);
        if (loaded.source !== 'project') throw new InputError('설치된 스킬 지침을 확인할 수 없습니다.');
        return commit(base,stage,repository,skill,entry,root);
      } finally { await rm(stage,{recursive:true,force:true}); }
    })().catch(error => {
      if (error instanceof InputError) throw error;
      throw new InputError('스킬 설치 파일을 읽거나 저장하지 못했습니다. 저장소와 작업실 폴더를 확인해 주세요.');
    }).finally(() => inflight.delete(key));
    inflight.set(key,operation);
    return operation;
  }
  return install;
}
