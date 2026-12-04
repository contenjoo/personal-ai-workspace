import {randomUUID} from 'node:crypto';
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
    store.exec('CREATE TABLE IF NOT EXISTS canva_grant_generation (id INTEGER PRIMARY KEY CHECK(id=1), generation TEXT NOT NULL); ' +
      'CREATE TABLE IF NOT EXISTS canva_edit_bindings (transaction_id TEXT PRIMARY KEY, via INTEGER NOT NULL, generation TEXT NOT NULL)');
    store.prepare('INSERT OR IGNORE INTO canva_grant_generation VALUES(1,?)').run(randomUUID());
    return store;
  }
  function select(value) {
    const store=db();
    store.exec('BEGIN IMMEDIATE');
    try {
      store.prepare('UPDATE canva_grant_generation SET generation=? WHERE id=1').run(randomUUID());
      store.prepare('DELETE FROM canva_edit_bindings').run();
      store.prepare('INSERT INTO canva_connection_path VALUES(1,?) ON CONFLICT(id) DO UPDATE SET via_claude=excluded.via_claude').run(value);
      store.exec('COMMIT');
    } catch(error) {store.exec('ROLLBACK');throw error;}
  }
  function selection() {return db().prepare('SELECT via_claude FROM canva_connection_path WHERE id=1').get()?.via_claude ?? 0;}
  function client() {
    const choice=selection();
    if (choice===1) return bridge;
    if (choice===0 && oauth.status().connected) return remote;
    throw new InputError('왼쪽 커넥트에서 Canva를 연결한 뒤 다시 요청해 주세요.');
  }
  function contentClient() {
    const provider=client();
    if (provider===remote && oauth.status().contentAuthorized===false)
      throw new InputError('커넥트의 Canva에서 편집·내보내기 권한을 추가해 주세요.');
    return provider;
  }
  function generation(){return db().prepare('SELECT generation FROM canva_grant_generation WHERE id=1').get().generation;}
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
    async prepareTextEdit(target,options) {
      const provider=contentClient(), epoch=generation(), via=selection();
      const draft=await provider.prepareTextEdit(target,options);
      try {
        const bound=db().prepare('INSERT INTO canva_edit_bindings SELECT ?,?,generation FROM canva_grant_generation WHERE id=1 AND generation=?')
          .run(draft.transactionId,via,epoch);
        if(!bound.changes) throw new InputError('Canva 연결이 변경됐습니다. 다시 요청해 주세요.');
        return draft;
      } catch(error) {
        if(epoch===generation() && via===selection()) await provider.finishTextEdit(draft.transactionId,'cancel').catch(()=>{});
        throw error;
      }
    },
    async finishTextEdit(txn,action) {
      const provider=contentClient(), store=db();
      if (!['commit','cancel'].includes(action)) throw new InputError('Canva 편집 초안 처리 방법을 확인해 주세요.');
      const claim=store.prepare('DELETE FROM canva_edit_bindings WHERE transaction_id=? AND via=? AND generation=(SELECT generation FROM canva_grant_generation WHERE id=1)').run(txn,selection());
      if (!claim.changes) throw new InputError('이 Canva 연결의 편집 초안을 찾을 수 없습니다. 디자인을 다시 열어 주세요.');
      return provider.finishTextEdit(txn,action);
    },
    exportDesign:(target,options)=>contentClient().exportDesign(target,options),
    listTools:()=>client().listTools(),
    search:(query,options)=>client().search(query,options),
    getDesign:target=>client().getDesign(target),
  };
}
