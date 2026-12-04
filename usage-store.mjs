import {openStore} from './store.mjs';

const valid = value => Number.isSafeInteger(value) && value >= 0;
function counts(input,output) {
  return valid(input) && valid(output) ? {input,output} : undefined;
}

export function responseCounts(usage) {
  return counts(usage?.input_tokens,usage?.output_tokens);
}

export function claudeCounts(usage) {
  if (!responseCounts(usage)) return;
  const read=usage.cache_read_input_tokens ?? 0;
  const written=usage.cache_creation_input_tokens ?? 0;
  if (valid(read) && valid(written)) return counts(usage.input_tokens+read+written,usage.output_tokens);
}

export function codexCounts(stdout) {
  let total;
  for (const line of stdout.split('\n')) {
    if (!line.includes('turn.completed')) continue;
    let event;
    try {event=JSON.parse(line);} catch {continue;}
    const item=event.type==='turn.completed' && responseCounts(event.usage);
    if (item) total=counts((total?.input ?? 0)+item.input,(total?.output ?? 0)+item.output);
  }
  return total;
}

function db() {
  const store=openStore();
  store.exec(`CREATE TABLE IF NOT EXISTS ai_usage_totals (
    provider TEXT PRIMARY KEY, since TEXT NOT NULL, calls INTEGER NOT NULL, measured INTEGER NOT NULL,
    input INTEGER NOT NULL, output INTEGER NOT NULL
  )`);
  return store;
}

export async function measureCall(provider,operation) {
  let reported;
  try {
    return await operation(value=>{if (value) reported=counts(value.input,value.output);});
  } finally {
    // A metrics write must not turn an already-completed model call into a retry.
    try {
      db().prepare(`INSERT INTO ai_usage_totals VALUES (?, ?, 1, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET calls=calls+1, measured=measured+excluded.measured,
          input=input+excluded.input, output=output+excluded.output`).run(
        provider,new Date().toISOString(),reported ? 1 : 0,reported?.input ?? 0,reported?.output ?? 0);
    } catch (error) { console.error('사용량 집계 저장 실패',error.code || 'storage'); }
  }
}

export function workspaceUsage(provider) {
  const row=db().prepare('SELECT calls, measured AS measuredCalls, input AS inputTokens, output AS outputTokens, since FROM ai_usage_totals WHERE provider=?').get(provider);
  return row || {calls:0,measuredCalls:0,inputTokens:0,outputTokens:0,since:null};
}
