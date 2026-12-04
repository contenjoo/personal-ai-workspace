import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {appRoot,projectSkillsRoot} from './skills-paths.mjs';
const headerSize = 24 * 1024;
const instructionChars = 24_000;
const referenceChars = 5_000;
const referenceCount = 4;
const allowedReferences = new Set(['.md', '.txt', '.rst']);
const optionalYaml = import('yaml').then(module => module.parse, error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return null;
});

function inside(directory, candidate) {
  const path = relative(directory, candidate);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
}

function unavailable(error) {
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error?.code);
}

// Read only regular files inside the current package. Attachments and the user's home are never skill sources.
async function readText(directory, path, bytes) {
  let file;
  try {
    const candidate = await realpath(path);
    if (!inside(directory, candidate)) return null;
    file = await open(candidate, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    const stat = await file.stat();
    if (!stat.isFile()) return null;
    const chunk = Buffer.alloc(Math.min(stat.size, bytes));
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesRead } = await file.read(chunk, offset, chunk.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const data = chunk.subarray(0, offset);
    if (data.includes(0)) return null;
    return { text: data.toString('utf8'), more: stat.size > bytes };
  } catch (error) {
    if (unavailable(error)) return null;
    throw error;
  } finally {
    await file?.close();
  }
}

function splitManifest(text) {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match ? { header: match[1], body: text.slice(match[0].length).trim() } : null;
}

// All bundled manifests use plain single-line scalars so the existing local app also starts before npm ci.
async function metadata(header, source) {
  const parse = await optionalYaml;
  if (parse) {
    try { return parse(header, { maxAliasCount: 0, logLevel:'silent' }); } catch { return null; }
  }
  if (source !== 'bundled') return null;
  return Object.fromEntries(header.split(/\r?\n/).flatMap(line => {
    const match = /^(name|  display-name|description):\s+(.+)$/.exec(line);
    return match ? [[match[1].trim(), match[2]]] : [];
  }));
}

function compact(value, max) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

function excerpt(value, max, more) {
  if (value.length <= max && !more) return value;
  return value.slice(0, max) + '\n[… 분량 제한으로 일부만 표시]';
}

function referencedFiles(body) {
  const out = new Set();
  for (const match of body.matchAll(/(?:\]\(\s*(?:<([^>\n]+)>|([^\s)#]+))|\x60([^\x60\n]+)\x60)/g)) {
    let target;
    try { target = decodeURIComponent((match[1] || match[2] || match[3]).split('#')[0]); } catch { continue; }
    if (!target || target.length > 320 || isAbsolute(target) || /[:\\?\x00-\x1f]/.test(target)) continue;
    target = target.replace(/^\.\//, '');
    if (target.split('/').some(part => !part || part.startsWith('.')) || !allowedReferences.has(extname(target).toLowerCase())) continue;
    if (target !== 'SKILL.md') out.add(target);
  }
  return out;
}

export function createSkillCatalog({root=appRoot, projectRoot=projectSkillsRoot(root)} = {}) {
  async function index() {
    const skills = new Map();
    for (const [source, parent, sub] of [['bundled',root,'skills'],['project',projectRoot,join('.agents','skills')]]) {
      const path=resolve(parent,sub);
      let entries, base;
      try {
        if (source==='project' && projectRoot!==root && !(await lstat(parent)).isDirectory()) continue;
        base=await realpath(parent);
        const directory = await realpath(path);
        if (!inside(base, directory)) continue;
        entries = await readdir(directory, {withFileTypes:true});
      } catch (error) {
        if (unavailable(error)) continue;
        throw error;
      }
      for (const file of entries) {
        const id = file.name;
        if ((!file.isDirectory() && !file.isSymbolicLink()) || id.startsWith('.') || id.length > 128) continue;
        let directory;
        try { directory = await realpath(join(path, id)); } catch (error) {
          if (unavailable(error)) continue;
          throw error;
        }
        if (!inside(base, directory) || directory === base || (source==='project' && projectRoot!==root && skills.has(id))) continue;
        const data = await readText(directory, join(directory, 'SKILL.md'), headerSize);
        const manifest = data && splitManifest(data.text);
        if (!manifest) continue;
        const info = await metadata(manifest.header, source);
        const name = compact(info?.name, 128);
        const description = compact(info?.description, 1024);
        if (!name || !description) continue;
        const label = compact(info?.['display-name'] || info?.metadata?.['display-name'] || name, 120);
        skills.set(id, {summary:{id, name, label, description, source}, directory});
      }
    }
    return skills;
  }

  async function list() {
    return Array.from((await index()).values(), entry => entry.summary).sort((a, b) => a.id.localeCompare(b.id));
  }

  async function load(ids) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('적용할 스킬 목록을 확인해 주세요.');
    const skills = await index();
    const output = [];
    for (const id of new Set(ids)) {
      const entry = skills.get(id);
      if (!entry) throw new Error('선택한 스킬을 찾을 수 없습니다. 스킬 목록을 새로 고친 후 다시 요청해 주세요.');
      const file = await readText(entry.directory, join(entry.directory, 'SKILL.md'), headerSize + instructionChars * 4);
      const manifest = file && splitManifest(file.text);
      if (!manifest?.body) throw new Error('선택한 스킬의 지침을 읽을 수 없습니다.');
      const instructions = excerpt(manifest.body, instructionChars, file.more);
      const references = [];
      for (const path of referencedFiles(instructions)) {
        const ref = await readText(entry.directory, join(entry.directory, path), referenceChars * 4);
        if (ref?.text.trim()) references.push({path, text:excerpt(ref.text.trim(), referenceChars, ref.more)});
        if (references.length >= referenceCount) break;
      }
      output.push({...entry.summary, instructions, references});
    }
    return output;
  }

  return {list, load};
}
