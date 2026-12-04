const searchEndpoint = 'https://skills.sh/api/search';
const resultLimit = 8;
const maxResponseBytes = 96 * 1024;
const githubRepository = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i;
const skillSlug = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const knownSpellings = new Map([['.net','dotnet'],['node.js','nodejs'],['next.js','nextjs'],['vue.js','vuejs']]);

// The planner supplies generic capability keywords. Reject identifiers, paths and whole sentences at this boundary too.
export function normalizeSkillQuery(value) {
  if (typeof value !== 'string' || value.length > 64 || /[\x00-\x1f\x7f]/.test(value)) return '';
  const words = value.trim().toLowerCase().split(/ +/).map(word => knownSpellings.get(word) || word);
  if (words.length > 4 || words.join(' ').length < 2) return '';
  const valid = words.every(word => /^(?=.{1,24}$)(?=.*[a-z])[a-z0-9]+(?:-[a-z0-9]+)*(?:\+\+|#)?$/.test(word) && !/\d{3,}/.test(word));
  return valid ? words.join(' ') : '';
}

function readable(value, length) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim().slice(0,length);
}

function candidate(row) {
  if (!row || typeof row.source !== 'string' || typeof row.id !== 'string' || (row.sourceType && row.sourceType !== 'github')) return;
  const repository = row.source.toLowerCase();
  if (!githubRepository.test(repository) || ['.','..'].includes(repository.split('/')[1])) return;
  const parts = row.id.split('/');
  if (parts.length !== 3 || parts.slice(0,2).join('/').toLowerCase() !== repository) return;
  const skill = parts[2];
  if (!skillSlug.test(skill) || ['constructor','prototype','__proto__'].includes(skill) ||
      (row.skillId !== undefined && row.skillId !== skill) || (row.slug !== undefined && row.slug !== skill)) return;
  const item = {repository, skill, name:readable(row.name,120) || skill};
  const description = readable(row.description,500);
  if (description) item.description = description;
  if (Number.isSafeInteger(row.installs) && row.installs >= 0) item.installs = row.installs;
  return item;
}

async function readDirectoryResult(response) {
  const tooLarge = () => new Error('스킬 검색 결과가 너무 큽니다. 검색 범위를 줄여 주세요.');
  if (Number(response.headers.get('content-length')) > maxResponseBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (!response.body) throw new Error('스킬 디렉터리의 응답이 비어 있습니다.');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) { await reader.cancel(); throw tooLarge(); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks,size).toString('utf8')); } catch {}
  if (!Array.isArray(parsed?.skills)) throw new Error('스킬 디렉터리의 응답 형식을 확인할 수 없습니다.');
  return parsed.skills;
}

async function fetchMatches(query,fetchImpl,signal) {
  const url = new URL(searchEndpoint);
  url.searchParams.set('q',query);
  url.searchParams.set('limit',String(resultLimit));
  let response;
  try {
    response = await fetchImpl(url,{headers:{Accept:'application/json'},redirect:'error',signal});
  } catch { throw new Error('공개 스킬 디렉터리에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.'); }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429) throw new Error('스킬 검색 요청이 많습니다. 잠시 후 다시 시도해 주세요.');
    throw new Error('공개 스킬 디렉터리가 검색에 응답하지 않았습니다.');
  }
  const results = new Map();
  for (const row of await readDirectoryResult(response)) {
    const match = candidate(row);
    if (!match) continue;
    const key = match.repository + '/' + match.skill;
    if (!results.has(key)) results.set(key,match);
    if (results.size === resultLimit) break;
  }
  return [...results.values()];
}

// The directory's single-keyword and multi-keyword rankings differ. Only pay for a second lookup
// when the exact query is empty or copies of one skill have crowded other choices out.
function shorterQuery(query, matches, copies) {
  const words = query.split(' ');
  if (words.length < 2) return '';
  if (matches.length && ![...copies.values()].some(count => count >= 3) &&
      (matches.length - copies.size) * 2 < matches.length) return '';

  const generic = new Set(['a','an','and','best','build','create','for','generate','how','new','practice','practices','the','to','using','with']);
  const terms = words.filter(word => word.length >= 2 && !generic.has(word));
  const skills = [...copies.keys()].map(slug => slug.split(/[._-]+/));
  // A technology shared across distinct matching skills is a better anchor than a generic modifier.
  const score = term => skills.reduce((count, tokens) => count + Number(tokens.includes(term)), 0);
  return terms.sort((a,b) => score(b) - score(a))[0] || '';
}

function diverseMatches(primary, supplemental, copies) {
  const firstSupplement = new Map();
  for (const item of supplemental) {
    if (!firstSupplement.has(item.skill)) firstSupplement.set(item.skill,item);
  }
  const selected = new Map();
  const add = item => {
    if (!item || selected.has(item.skill) || selected.size >= resultLimit) return;
    // When original slots disagree on the source of the same slug, keep the directory's
    // best-ranked match for that slug in the focused query. Install counts do not identify its author.
    const focused = copies.get(item.skill) > 1 && firstSupplement.get(item.skill);
    selected.set(item.skill,focused || item);
  };
  for (let i=0; i<Math.max(primary.length,supplemental.length); i++) {
    add(primary[i]);
    add(supplemental[i]);
  }
  return [...selected.values()];
}

export async function searchPublicSkills(query, {fetchImpl = fetch} = {}) {
  const normalized = normalizeSkillQuery(query);
  if (!normalized) return [];
  const signal = AbortSignal.timeout(8_000);
  const primary = await fetchMatches(normalized,fetchImpl,signal);
  const copies = new Map();
  for (const match of primary) copies.set(match.skill,(copies.get(match.skill) || 0) + 1);
  const focused = shorterQuery(normalized,primary,copies);
  let supplemental = [];
  if (focused) {
    try { supplemental = await fetchMatches(focused,fetchImpl,signal); }
    catch (error) { if (!primary.length) throw error; }
  }
  return diverseMatches(primary,supplemental,copies);
}
