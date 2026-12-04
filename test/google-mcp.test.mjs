import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGoogleMcpClient, googleMcpConfig, googleMcpPlugins } from '../google-mcp.mjs';

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(),'google-plugin-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  return home;
}

test('standalone Drive and Calendar MCP registrations expose only their own tool and report missing permission', async t => {
  const home = await temporaryHome(t);
  for (const plugin of googleMcpPlugins) {
    const config = googleMcpConfig(plugin.id);
    assert.ok(!JSON.stringify(config).includes('SECRET'));
    const other = googleMcpPlugins.find(p => p.id !== plugin.id);
    const args = plugin.id === 'calendar' ? {startDate:'2026-12-01',endDate:'2026-12-02'} : {query:'제안서'};
    const meta = {'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}};
    const message = (id,method,params) => ({jsonrpc:'2.0',id,method,params});
    const messages = [
      message(1,'initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}}),
      {jsonrpc:'2.0',method:'notifications/initialized'}, message(2,'tools/list',{}),
      message(3,'tools/call',{name:other.tool,arguments:args}),
      message(4,'tools/call',{name:plugin.tool,arguments:{...args,access_token:'should-not-be-used'}}),
      message(5,'tools/call',{name:plugin.tool,arguments:args}),
      message(6,'server/discover',{_meta:meta}), message(7,'tools/list',{_meta:meta}),
    ];
    const run = spawnSync(config.command,config.args,{env:{HOME:home,GYEOT_HOME:home},encoding:'utf8',timeout:5000,
      input:messages.map(value => JSON.stringify(value)).join('\n')+'\n'});
    assert.equal(run.status,0,run.stderr);
    const [init,list,wrong,extra,denied,modern,modernTools] = run.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(init.result.serverInfo.name,plugin.serverName);
    assert.deepEqual(list.result.tools.map(tool => tool.name),[plugin.tool]);
    assert.equal(list.result.tools[0].annotations.readOnlyHint,true);
    assert.equal(list.result.tools[0].outputSchema.type,'object');
    assert.equal(wrong.error.code,-32602);
    assert.equal(extra.result.isError,true);
    assert.match(extra.result.content[0].text,/검색 조건/);
    assert.equal(denied.result.isError,true);
    assert.match(denied.result.content[0].text,/커넥트|권한|연결/);
    assert.equal(modern.result._meta['io.modelcontextprotocol/serverInfo'].name,plugin.serverName);
    assert.deepEqual(modernTools.result.tools.map(tool => tool.name),[plugin.tool]);
  }
});

test('chat client launches each real MCP protocol server and returns structured data', async t => {
  const home = await temporaryHome(t);
  const fixture = join(home,'fixture.mjs');
  const url = new URL('../google-mcp-server.mjs',import.meta.url).href;
  await writeFile(fixture, [
    'import {serveGoogleMcp} from ' + JSON.stringify(url) + ';',
    'const google = {',
    ' searchDrive:async ({query})=>({items:[{title:query,url:"",mimeType:"text/plain",modifiedTime:""}],truncated:true}),',
    ' listEvents:async ({startDate,endDate})=>({items:[{title:"회의",url:"",start:startDate,end:endDate,allDay:true}],truncated:false}),',
    '};',
    'await serveGoogleMcp(process.argv[2],google);',
  ].join('\n'));
  const launched = [];
  const client = createGoogleMcpClient({
    status:()=>({drive:true,calendar:true}), configFor:service=>{
      launched.push(service);
      return {command:process.execPath,args:[fixture,service],env:{GYEOT_HOME:home}};
    },
  });
  assert.deepEqual(client.status(),{drive:true,calendar:true});
  const [drive,cal] = await Promise.all([client.searchDrive({query:'제안서'}),client.listEvents({startDate:'2026-12-01',endDate:'2026-12-03'})]);
  assert.deepEqual(launched.sort(),['calendar','drive']);
  assert.equal(drive.items[0].title,'제안서');
  assert.equal(drive.truncated,true);
  assert.equal(cal.items[0].allDay,true);
  assert.equal(cal.items[0].start,'2026-12-01');
  assert.equal(cal.items[0].end,'2026-12-03');
});

test('a stalled or missing MCP server returns an actionable bounded failure', async () => {
  const status = () => ({connected:true,drive:true,calendar:true});
  const never = createGoogleMcpClient({status,timeoutMs:120,configFor:()=>({
    command:process.execPath,args:['--input-type=module','-e','process.stdin.resume();setInterval(()=>{},10000);'],
  })});
  await assert.rejects(never.searchDrive({}),/시간이 초과/);
  const missing = createGoogleMcpClient({status,configFor:()=>({command:'/missing-local-mcp-test-binary',args:[]})});
  await assert.rejects(missing.listEvents({}),/플러그인에 연결/);
});
