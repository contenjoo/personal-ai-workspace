import {createCanvaConnector} from './canva-connect.mjs';
import {createCanvaMcpClient} from './canva-mcp.mjs';
import {createClaudeCanvaBridge} from './canva-claude.mjs';
import {openStore,InputError} from './store.mjs';

export function createCanvaWorkspace({oauth=createCanvaConnector(),bridge=createClaudeCanvaBridge(),remote=createCanvaMcpClient({accessToken:opts=>oauth.accessToken(opts)})}={}) {
  let recentProbe, selectionVersion=0, pendingDirect;
  async function available() {
    if (recentProbe && Date.now()<recentProbe.until) return recentProbe.available;
    const available=await bridge.available().catch(()=>false);
    recentProbe={available,until:Date.now()+10000};
    return available;
  }
  function db() {
    const store=openStore();
    store.exec('CREATE TABLE IF NOT EXISTS canva_connection_path (id INTEGER PRIMARY KEY CHECK(id=1), via_claude INTEGER NOT NULL)');
    return store;
  }
  function select(value) {
    db().prepare('INSERT INTO canva_connection_path VALUES(1,?) ON CONFLICT(id) DO UPDATE SET via_claude=excluded.via_claude').run(value);
  }
  function selection() {return db().prepare('SELECT via_claude FROM canva_connection_path WHERE id=1').get()?.via_claude ?? 0;}
  function client() {
    const choice=selection();
    if (choice===1) return bridge;
    if (choice===0 && oauth.status().connected) return remote;
    throw new InputError('왼쪽 커넥트에서 Canva를 연결한 뒤 다시 요청해 주세요.');
  }
  return {
    async status(origin) {
      const direct=oauth.status(), choice=selection(), enabled=choice===1;
      const ready=await available();
      const mode=enabled ? 'claude' : choice===0 && direct.connected ? 'direct' : null;
      return {...direct,connected:enabled ? ready : mode==='direct',bridgeEnabled:enabled,bridgeAvailable:ready,
        mode,redirectUri:origin+'/auth/canva/callback'};
    },
    async useClaude() {
      const version=++selectionVersion;
      // Probe read tools before making this account available to chat.
      await bridge.listTools();
      if (version!==selectionVersion) throw new InputError('Canva 연결 선택이 바뀌었습니다. 현재 상태를 확인해 주세요.');
      recentProbe={available:true,until:Date.now()+10000};
      select(1);
    },
    configure(body) {const result=oauth.configure(body);selectionVersion++;return result;},
    begin(args) {const flow=oauth.begin(args);pendingDirect=++selectionVersion;return flow;},
    async complete(args) {
      const version=pendingDirect;
      if (version===undefined || version!==selectionVersion) throw new InputError('Canva 연결 선택이 바뀌었습니다. 다시 연결해 주세요.');
      await oauth.complete(args);
      if (version!==selectionVersion) throw new InputError('Canva 연결 선택이 바뀌었습니다. 현재 상태를 확인해 주세요.');
      select(0);
    },
    disconnect() {
      selectionVersion++;
      if (selection()===0) oauth.disconnect();
      select(-1);
    },
    listTools:()=>client().listTools(),
    search:(query,options)=>client().search(query,options),
    getDesign:target=>client().getDesign(target),
  };
}
