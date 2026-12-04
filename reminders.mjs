import { InputError, getTask, openStore } from './store.mjs';

export function listReminders() {
  return openStore().prepare('SELECT task_id AS taskId, due_at AS dueAt FROM reminders ORDER BY due_at')
    .all().map(row => ({ ...row, dismissed: false }));
}
export function remindAtStart(id, now = Date.now()) {
  const event = getTask(id)?.event;
  if (!event) throw new InputError('이 작업에는 등록할 일정이 없습니다.');
  const existing = openStore().prepare('SELECT due_at FROM reminders WHERE task_id=?').get(id);
  if (existing) return { taskId:id, dueAt:existing.due_at, dismissed:false };
  // Calendar exports and reminders both use local wall-clock time on this computer.
  const local = new Date(event.date + 'T' + event.start + ':00');
  if (local.valueOf() <= now || !Number.isFinite(local.valueOf())) throw new InputError('이미 지난 일정에는 알림을 등록할 수 없습니다.');
  const due = local.toISOString();
  openStore().prepare('INSERT INTO reminders(task_id, due_at) VALUES (?,?) ON CONFLICT(task_id) DO NOTHING').run(id,due);
  return {taskId:id, dueAt:due, dismissed:false};
}
export function clearReminder(id) {
  openStore().prepare('DELETE FROM reminders WHERE task_id=?').run(id);
}

