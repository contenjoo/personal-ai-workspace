import {addTask,getTask,InputError,openStore} from './store.mjs';

function existing(db, sourceId) {
  return db.prepare('SELECT task_id FROM local_history_imports WHERE source_id=?').get(sourceId)?.task_id;
}

export function createLocalHistory(sources) {
  async function list(options) {
    const page = await sources.list(options);
    const lookup = openStore().prepare('SELECT task_id FROM local_history_imports WHERE source_id=?');
    return {...page, items:page.items.map(item => ({...item, taskId:lookup.get(item.id)?.task_id || null}))};
  }

  async function importChat(sourceId) {
    if (typeof sourceId !== 'string' || !sourceId || sourceId.length > 200) {
      throw new InputError('가져올 대화를 목록에서 골라 주세요.');
    }
    const db = openStore();
    const previous = existing(db,sourceId);
    if (previous) return {taskId:previous,imported:false};
    const source = await sources.read(sourceId);
    if (!source.messages.length) throw new InputError('이 기록에는 가져올 사용자 또는 AI 메시지가 없습니다.');

    db.exec('BEGIN IMMEDIATE');
    try {
      // Recheck under the write lock. Two windows may have just read the same session.
      const saved = existing(db,sourceId);
      if (saved) {
        db.exec('COMMIT');
        return {taskId:saved,imported:false};
      }
      const brand = {codex:'Codex',claude:'Claude Code',gemini:'Gemini CLI'}[source.provider];
      const title = source.title?.replace(/[\0\r\n]+/g,' ').trim().slice(0,200) || brand + ' 대화';
      const updatedAt = new Date(source.updatedAt).toISOString();
      const meta = {provider:source.provider,count:source.messages.length,updatedAt};
      const task = addTask({provider:source.provider,request:title,title,body:brand + '에서 가져온 대화입니다.'},null,meta);
      db.prepare('INSERT INTO local_history_imports (source_id,task_id) VALUES (?,?)').run(sourceId,task.id);
      const insert = db.prepare('INSERT INTO local_history_messages (task_id,position,role,text,at) VALUES (?,?,?,?,?)');
      source.messages.forEach(({role,text,at},index) => insert.run(task.id,index,role,text,at || null));
      db.exec('COMMIT');
      return {taskId:task.id,imported:true};
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {list,importChat};
}

export function importedChat(taskId) {
  const task = getTask(taskId);
  if (!task?.localHistory) return null;
  const messages = openStore().prepare('SELECT role,text,at FROM local_history_messages WHERE task_id=? ORDER BY position').all(taskId);
  return {provider:task.localHistory.provider,title:task.title,messages};
}

export function importedContext(taskId) {
  const recent = openStore().prepare(
    'SELECT role,text FROM local_history_messages WHERE task_id=? ORDER BY position DESC LIMIT 16'
  ).all(taskId);
  const messages = [];
  let room = 16000;
  for (const row of recent) {
    if (room === 0) break;
    const length = Math.min(room,6000,row.text.length);
    const text = row.text.length === length ? row.text : row.text.slice(0,Math.floor(length/2)) +
      ' […] ' + row.text.slice(row.text.length - Math.ceil(length/2));
    messages.unshift({role:row.role,text});
    room -= length;
  }
  return messages;
}
