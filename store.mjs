import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let database;
export function openStore() {
  if (database) return database;
  const directory = process.env.GYEOT_HOME || join(homedir(), '.gyeot');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'tasks.sqlite');
  closeSync(openSync(path, 'a', 0o600));
  const conn = new DatabaseSync(path);
  try {
    conn.exec(`PRAGMA busy_timeout=3500;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS canva_drafts (task_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_receipts (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, task_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS local_history_imports (source_id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS local_history_messages (task_id TEXT NOT NULL, position INTEGER NOT NULL,
        role TEXT NOT NULL, text TEXT NOT NULL, at TEXT, PRIMARY KEY(task_id, position)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS reminders (task_id TEXT PRIMARY KEY, due_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS preferences (id INTEGER PRIMARY KEY, text TEXT NOT NULL);`);
  } catch (error) { conn.close(); throw error; }
  database = conn;
  return conn;
}

export class InputError extends Error {}
export function stringField(input, max, label, optional = false) {
  if (typeof input !== 'string' || (!optional && !input.trim()) || input.length > max || input.includes('\0')) {
    throw new InputError(label + ' 입력을 확인해 주세요. 최대 ' + max + '자입니다.');
  }
  return input.trim();
}
export function getPreferences() {
  return openStore().prepare('SELECT text FROM preferences WHERE id=1').get()?.text || '';
}
export function setPreferences(value) {
  const text = stringField(value, 3000, '선호', true);
  openStore().prepare('INSERT INTO preferences VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET text=excluded.text').run(text);
  return text;
}
export function normalizeEvent(value) {
  if (value == null) return undefined;
  const title = stringField(value.title, 240, '일정 제목');
  const location = stringField(value.location ?? '', 1200, '장소', true);
  const { date, start, end } = value;
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const instant = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + 'T12:00:00Z') : null;
  if (!instant || !Number.isFinite(instant.valueOf()) || instant.toISOString().slice(0,10) !== date ||
      typeof start !== 'string' || !clock.test(start) || typeof end !== 'string' || !clock.test(end) || end <= start) {
    throw new InputError('일정은 유효한 날짜와 같은 날의 시작·종료 시각이 필요합니다.');
  }
  return { title, date, start, end, location };
}
export function addTask(input, receipt, localHistory) {
  const record = {
    id: randomUUID(), createdAt: new Date().toISOString(), provider: stringField(input.provider, 60, 'AI'),
    request: stringField(input.request, 8000, '요청'), title: stringField(input.title, 240, '제목'),
    body: stringField(input.body, 48000, '본문'), event: normalizeEvent(input.event),
  };
  if (localHistory) {
    record.localHistory = localHistory;
    record.createdAt = localHistory.updatedAt;
  }
  if (receipt) {
    if (input.entrustedJobId) record.entrustedJobId=input.entrustedJobId;
    if (input.entrustedAnchor) record.entrustedAnchor=true;
    if (input.easyCutNotice) record.easyCutNotice=input.easyCutNotice;
    record.inputs = input.inputs;
    record.artifacts = input.artifacts;
    if (input.canvaDraft) record.canvaDraft = {state:'pending', format:input.canvaDraft.format || null};
    if (input.model) record.model = input.model;
    if (input.team?.length) record.team = input.team;
    if (input.activity?.length) record.activity = input.activity;
    if (input.surface) record.surface = input.surface;
    if (input.issues?.length) record.issues = input.issues;
    if (input.sources?.length) record.sources = input.sources;
    if (input.skills?.length) record.skills = input.skills.map(({id,name}) => ({id,name}));
    if (input.skillDiscovery) {
      const {status, repository, skill} = input.skillDiscovery;
      record.skillDiscovery = {status, repository, skill};
    }
    if (input.parentId) record.parentId = input.parentId;
  }
  const db = openStore();
  const ownTransaction=!db.isTransaction;
  if (ownTransaction) db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO tasks VALUES (?, ?, ?)').run(record.id, record.createdAt, JSON.stringify(record));
    if (record.canvaDraft) db.prepare('INSERT INTO canva_drafts VALUES (?, ?)').run(record.id, JSON.stringify(input.canvaDraft));
    if (receipt) db.prepare('INSERT INTO work_receipts VALUES (?, ?, ?)').run(receipt.id, receipt.fingerprint, record.id);
    if (ownTransaction) db.exec('COMMIT');
  } catch (error) { if (ownTransaction) db.exec('ROLLBACK'); throw error; }
  return record;
}
export function findCompletedWork(id) {
  const row = openStore().prepare('SELECT fingerprint, data FROM work_receipts JOIN tasks ON tasks.id=task_id WHERE request_id=?').get(id);
  return row && {fingerprint:row.fingerprint, task:JSON.parse(row.data)};
}
export function listTasks() {
  return openStore().prepare('SELECT data FROM tasks ORDER BY created_at DESC, rowid DESC').all().map(row => JSON.parse(row.data));
}
export function saveEasyCutNotice(id, message, activity) {
  openStore().prepare("UPDATE tasks SET data=json_set(data,'$.easyCutNotice',?,'$.activity',json(?)) WHERE id=?").run(message,JSON.stringify(activity),id);
}
export function getTask(id) {
  const row = openStore().prepare('SELECT data FROM tasks WHERE id=?').get(id);
  return row ? JSON.parse(row.data) : undefined;
}
function escapeText(value) {
  return value.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/[,;]/g, c => '\\' + c);
}
function fold(line) {
  let result = '', bytes = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 75) { result += '\r\n '; bytes = 1; }
    result += char;
    bytes += size;
  }
  return result;
}
export function calendarFile(task) {
  const event = task.event;
  const time = hhmm => event.date.replaceAll('-', '') + 'T' + hhmm.replace(':', '') + '00';
  const stamp = task.createdAt.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Gyeot//Personal Assistant//KO', 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT', 'UID:' + task.id + '@gyeot.local', 'DTSTAMP:' + stamp, 'DTSTART:' + time(event.start),
    'DTEND:' + time(event.end), 'SUMMARY:' + escapeText(event.title), 'LOCATION:' + escapeText(event.location),
    'DESCRIPTION:' + escapeText(task.body), 'END:VEVENT', 'END:VCALENDAR'].map(fold).join('\r\n') + '\r\n';
}

