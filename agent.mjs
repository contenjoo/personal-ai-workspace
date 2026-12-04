import { createWorkPlan, researchRules, researchShape, verifiedResearch } from './work-plan.mjs';
import { createSkillCatalog } from './skills-catalog.mjs';
import { codexModels, claudeModels, defaultModel } from './chat-models.mjs';
import { chatgptProvider, chatgptModels, sendPlanRequest } from './chatgpt-login.mjs';
import {runCli} from './cli-process.mjs';
import {geminiProvider,requestGemini} from './gemini-provider.mjs';
import {measureCall, claudeCounts, codexCounts, responseCounts} from './usage-store.mjs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const eventFields = ['title', 'date', 'start', 'end', 'location'];
const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'body', 'event'],
  properties: {
    title: { type: 'string' },
    body: { type: 'string' },
    event: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: eventFields,
          properties: Object.fromEntries(eventFields.map(key => [key, { type: 'string' }])),
        },
      ],
    },
  },
};

const instructions = [
  '사용자 개인 비서로서 요청과 선호에 맞는 결과물을 작성하세요. 사용자의 언어로 답하세요.',
  '메일·메시지 요청에는 바로 편집 가능한 초안을, 계획이나 비교 요청에는 구체적인 결과를 body에 적으세요.',
  '입력에 없는 실시간 정보나 외부 작업 완료를 지어내지 마세요. 전화·발송·예약·결제를 실제로 수행한 것으로 표현하지 마세요.',
  '도구를 사용하거나 파일을 열지 마세요. 요청 내용, 선호, 기준 날짜만 사용하세요.',
  'title은 짧은 결과 제목이고 body는 일반 텍스트입니다.',
  '사용자가 일정을 요청했고 하루 안의 날짜, 시작시간, 종료시간이나 소요시간이 명확한 경우에만 event를 포함하세요.',
  '날짜 YYYY-MM-DD, 현지 시각 HH:MM, 모르는 장소는 빈 문자열입니다. 그 외에는 event를 null로 두세요.',
].join('\n');

function validatedPlan(value) {
  const text = (v, limit) => typeof v === 'string' && v.trim().length > 0 && v.length <= limit;
  if (!text(value?.title, 240) || !text(value?.body, 48000)) throw new Error('invalid result');
  const result = { title: value.title.trim(), body: value.body.trim() };
  if (value.event == null) return result;

  const event = value.event;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  if (!text(event.title, 240) || typeof event.location !== 'string' || event.location.length > 1200 ||
      typeof event.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(event.date) ||
      !clock.test(event.start) || !clock.test(event.end) || event.end <= event.start) {
    throw new Error('invalid calendar event');
  }
  const date = new Date(event.date + 'T12:00:00Z');
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== event.date) {
    throw new Error('invalid calendar date');
  }
  return { ...result, event: Object.fromEntries(eventFields.map(key => [key, event[key].trim()])) };
}

async function codexProvider() {
  const provider = { id: 'codex', label: 'ChatGPT · Codex', available: false, loginCommand: 'codex login' };
  try {
    const { code, output } = await runCli('codex', ['login', 'status']);
    if (code === 0 && /^Logged in using ChatGPT\s*$/im.test(output)) {
      return { ...provider, available: true, detail: '이 컴퓨터의 Codex에 ChatGPT로 로그인되어 있습니다.' };
    }
    return { ...provider, detail: '터미널에서 Codex에 ChatGPT 계정으로 로그인한 뒤 연결 상태를 새로고침하세요.' };
  } catch (error) {
    const detail = error.code === 'ENOENT'
      ? '공식 Codex CLI를 설치한 뒤 ChatGPT 계정으로 로그인하세요.'
      : 'Codex 로그인 상태를 확인할 수 없습니다. 터미널에서 codex login status를 확인하세요.';
    return { ...provider, detail };
  }
}

async function claudeProvider() {
  const state = { id: 'claude', label: 'Claude · Claude Code', available: false, loginCommand: 'claude auth login' };
  try {
    const result = await runCli('claude', ['auth', 'status', '--json']);
    const auth = JSON.parse(result.stdout);
    const paid = ['pro', 'max', 'team', 'enterprise', 'ultra'].includes(String(auth.subscriptionType).toLowerCase());
    if (result.code === 0 && auth.loggedIn && auth.authMethod === 'claude.ai' && auth.apiProvider === 'firstParty' && paid) {
      return { ...state, available: true, detail: '이 컴퓨터에 로그인한 Claude 구독을 사용합니다.' };
    }
  } catch { /* A missing binary, an old binary or a signed-out account is unavailable. */ }
  return { ...state, detail: '공식 Claude Code를 설치하고 유료 Claude 계정으로 로그인해 주세요.' };
}

export function getConnections() {
  return Promise.all([chatgptProvider(),codexProvider(),claudeProvider(),geminiProvider()]);
}
export async function getProviders() {
  const providers = await getConnections();
  return Promise.all(providers.map(async p => {
    if (!p.available || p.id==='gemini') return p;
    const choices = p.id === 'claude' ? claudeModels : p.id === 'codex' ? await codexModels() : await chatgptModels().catch(()=>[]);
    return {...p, models:[defaultModel, ...choices]};
  }));
}

async function askProvider(provider, instructions, payload, schema, options = {}) {
  return measureCall(provider,note=>requestProvider(provider,instructions,payload,schema,options,note));
}

async function requestProvider(provider, instructions, payload, schema, { search = false, model = '' }, note) {
  const input = JSON.stringify(payload);
  if (provider === 'chatgpt') return parseResult(await sendPlanRequest({ instructions, input, schema, requestedModel:model, onUsage:usage=>note(responseCounts(usage)) }));
  if (provider === 'gemini') return requestGemini(instructions,payload,schema,model,usage=>note(responseCounts(usage)));
  if (provider === 'claude') {
    const args = ['-p', ...(model ? ['--model',model] : []), '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--tools', '',
      '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', '', '--settings', '{"disableAllHooks":true}', '--disable-slash-commands', '--system-prompt', instructions];
    const result = await runCli('claude', args, { input, timeout: 120000 });
    let reply;
    try {reply=JSON.parse(result.stdout); note(claudeCounts(reply?.usage));} catch { /* Some failed CLI calls emit plain text. */ }
    if (result.code !== 0) throw new Error('Claude가 응답을 완료하지 못했습니다. 로그인과 사용량을 확인해 주세요.');
    if (!reply) throw new Error('Claude 응답 형식을 확인할 수 없습니다.');
    if (reply.is_error) throw new Error('Claude가 작업을 완료하지 못했습니다. 구독 사용량과 요청을 확인해 주세요.');
    return reply.structured_output ?? parseResult(reply.result);
  }
  if (provider !== 'codex') throw new Error('지원하지 않는 AI 연결입니다.');
  const directory = await mkdtemp(join(tmpdir(), 'personal-assistant-'));
  try {
    const schemaPath = join(directory, 'result-schema.json');
    const resultPath = join(directory, 'result.json');
    await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
    const disabled = ['apps', 'plugins', 'hooks', 'memories', 'shell_tool', 'unified_exec', 'computer_use',
      'browser_use', 'browser_use_external', 'in_app_browser', 'image_generation', 'view_image', 'multi_agent', 'multi_agent_v2'];
    const args = [
      '--no-daemon', ...(search ? ['--search'] : []), '--ask-for-approval', 'never', 'exec', ...(model ? ['--model',model] : []), '--ignore-user-config', '--ignore-rules',
      '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never',
      '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
      '--json', ...(search ? [] : ['-c', 'web_search="disabled"']), '-c', 'project_doc_max_bytes=0',
      '-c', 'features.skip_host_skill_discovery=true', '-c', 'model_reasoning_effort="low"',
      ...disabled.flatMap(name => ['--disable', name]),
      '--output-schema', schemaPath, '--output-last-message', resultPath, '-',
    ];
    const { code, output, stdout } = await runCli('codex', args, { cwd: directory, input: instructions + '\n\n' + input, timeout: 120000 });
    note(codexCounts(stdout));
    if (code !== 0) {
      if (/unexpected argument|unknown feature|unrecognized option/i.test(output)) {
        throw new Error('Codex CLI를 최신 버전으로 업데이트한 뒤 다시 시도하세요.');
      }
      throw new Error('Codex가 요청을 완료하지 못했습니다. ChatGPT 로그인·구독 사용량·네트워크 연결을 확인하세요.');
    }
    try {
      const result = parseResult(await readFile(resultPath, 'utf8'));
      return search ? verifiedResearch(result, stdout) : result;
    } catch (error) {
      if (search) throw new Error('웹 검색에서 확인 가능한 공개 출처를 가져오지 못했습니다. 검색어나 주소를 확인해 주세요.');
      throw new Error('AI 결과 형식을 확인할 수 없습니다. 날짜와 요청을 구체적으로 적어 다시 시도하세요.');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function parseResult(raw) {
  try { return JSON.parse(raw); }
  catch { throw new Error('AI 결과 형식을 읽을 수 없습니다. 다시 시도해 주세요.'); }
}

async function checkProvider(provider) {
  if (provider === 'chatgpt') return;
  const check={codex:codexProvider,claude:claudeProvider,gemini:geminiProvider};
  if (!Object.hasOwn(check,provider)) throw new Error('지원하지 않는 AI 연결입니다.');
  const connection=await check[provider]();
  if (!connection.available) throw new Error(connection.detail);
}

export async function planTask({ provider, request, preferences, today }) {
  await checkProvider(provider);
  return validatedPlan(await askProvider(provider, instructions, { request, preferences, today }, schema));
}

export async function planWork({ provider, model = '', members = [], skillCatalog = createSkillCatalog(), ...context }) {
  await checkProvider(provider);
  const research = provider === 'codex'
    ? topic => askProvider(provider, researchRules, { topic }, researchShape, { search: true, model })
    : undefined;
  const askMember = (member,rules,input,shape) => askProvider(member.provider,rules,input,shape,{model:member.model});
  return createWorkPlan({...context,skillCatalog,members,askMember}, (rules, input, shape) => askProvider(provider, rules, input, shape, {model}), validatedPlan, research);
}
