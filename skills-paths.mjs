import {homedir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const appRoot=dirname(fileURLToPath(import.meta.url));
export function desktopSkillsRoot() {
  return join(process.env.GYEOT_HOME || join(homedir(),'.gyeot'),'skill-workspace');
}
export function projectSkillsRoot(root) {
  return process.env.WORKSPACE_DESKTOP==='1' && root===appRoot ? desktopSkillsRoot() : root;
}
