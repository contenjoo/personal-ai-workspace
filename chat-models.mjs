import {readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {InputError} from './store.mjs';

const supportedProviders = new Set(['codex','claude','chatgpt','gemini']);
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
export const defaultModel = {id:'', label:'구독 기본 모델'};

export function visibleModels(models) {
  return (Array.isArray(models) ? models : []).filter(row=>row?.visibility === 'list' && modelId.test(row.slug || ''))
    .map(row=>({id:row.slug, label:String(row.display_name || row.slug).slice(0,100)}));
}
export async function codexModels() {
  const home = process.env.CODEX_HOME || join(homedir(),'.codex');
  try { return visibleModels(JSON.parse(await readFile(join(home,'models_cache.json'),'utf8')).models); }
  catch { return []; }
}
export const claudeModels = ['sonnet','opus','haiku'].map(id=>({id,label:'Claude ' + id[0].toUpperCase() + id.slice(1)}));

export function requestedModels(body) {
  const list = body.models === undefined ? [{provider:body.provider,model:body.model}] : body.models;
  if (!Array.isArray(list) || !list.length || list.length > 3) throw new InputError('한 요청에 참여할 에이전트를 1~3명 선택해 주세요.');
  return list.map(row => {
    const provider = row?.provider, model = row?.model ?? '';
    if (!supportedProviders.has(provider) || typeof model !== 'string' || (model && !modelId.test(model))) throw new InputError('사용할 AI와 모델을 확인해 주세요.');
    return {provider,model};
  });
}
