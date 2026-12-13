import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import type { DatabaseManager } from './db.js';
import { detectProject } from '../project.js';
import { historyTextLength } from './history-text.js';

export type HistorySource = 'main' | 'worker' | 'unknown';
export type HistoryAuthor = 'human' | 'agent' | 'assistant' | 'system' | 'unknown';
export interface HistoryEntry {
  id: string;
  parentId?: string | null;
  parentKnown: boolean;
  sourceLine?: number;
  author: HistoryAuthor;
  kind: string;
  role?: string;
  contentChars?: number;
}
export interface HistorySession {
  id: string;
  project: string;
  cwd: string;
  sourcePath?: string;
  sourceType?: HistorySource;
  parentSessionId?: string;
  title?: string;
  historyEntries?: HistoryEntry[];
  messages?: Array<{ id:string;role:string;content:string }>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function origin(value: unknown): string | undefined {
  if (typeof value === 'string') return value.toLowerCase();
  const data = record(value);
  return typeof data?.type === 'string' ? data.type.toLowerCase() : undefined;
}

/** A main-chat file is not proof that every role=user message came from a human. */
export function inferHistorySource(sourcePath?: string, header?: unknown): HistorySource {
  const data = record(header);
  const explicit = origin(data?.sourceType ?? data?.source ?? data?.origin);
  if (explicit && ['worker', 'subagent', 'agent', 'delegated'].includes(explicit)) return 'worker';
  if (data?.parentSessionId || data?.parent_session_id || data?.agentId) return 'worker';
  if (sourcePath && /(?:^|[/\\])(?:subagent-sessions|subagent-artifacts|agent-sessions)(?:[/\\]|$)/i.test(sourcePath)) return 'worker';
  if (explicit === 'main' || explicit === 'human' || explicit === 'interactive') return 'main';
  if (sourcePath && /(?:^|[/\\])sessions(?:[/\\]|$)/i.test(sourcePath)) return 'main';
  return 'unknown';
}

export function parseHistoryEntry(value: unknown, source: HistorySource = 'unknown', sourceLine?: number): HistoryEntry | undefined {
  const data = record(value);
  if (!data || data.type === 'session' || typeof data.id !== 'string') return undefined;
  const message = record(data.message);
  const role = typeof message?.role === 'string' ? message.role : undefined;
  const explicit = origin(data.authorKind ?? data.author_kind ?? data.inputSource ?? data.source ?? message?.authorKind ?? message?.source);
  let author: HistoryAuthor = role === 'assistant' ? 'assistant' : role === 'system' ? 'system' : 'unknown';
  if (role === 'user') {
    if (explicit && ['human', 'interactive', 'keyboard'].includes(explicit)) author = 'human';
    else if (explicit && ['agent', 'worker', 'subagent', 'delegated'].includes(explicit)) author = 'agent';
    else if (explicit && ['system', 'automation', 'extension'].includes(explicit)) author = 'system';
    else if (source === 'worker') author = 'agent';
  }
  return {
    id: data.id,
    parentKnown: Object.prototype.hasOwnProperty.call(data, 'parentId'),
    ...(typeof data.parentId === 'string' || data.parentId === null ? { parentId: data.parentId } : {}),
    ...(sourceLine !== undefined ? { sourceLine } : {}),
    author,
    kind: typeof data.type === 'string' ? data.type : 'unknown',
    ...(role ? { role } : {}),
  };
}

export function canonicalHistoryProject(cwd: string, fallback: string): string {
  try { const detected = detectProject(undefined, cwd).name; return detected && detected !== path.basename(cwd) ? detected : fallback; } catch { return fallback; }
}

export function saveHistoryMetadata(dbManager: DatabaseManager, session: HistorySession): void {
  const db = dbManager.getDb();
  const canonical = canonicalHistoryProject(session.cwd, session.project);
  const source = session.sourceType ?? inferHistorySource(session.sourcePath);
  db.prepare(`
    INSERT INTO history_sessions (session_id,source_type,source_path,parent_session_id,canonical_project,title,storage_host)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET
      source_type=CASE WHEN history_sessions.source_type='worker' OR excluded.source_type='worker' THEN 'worker' WHEN excluded.source_type='unknown' THEN history_sessions.source_type ELSE excluded.source_type END,
      source_path=COALESCE(excluded.source_path,history_sessions.source_path),
      parent_session_id=COALESCE(excluded.parent_session_id,history_sessions.parent_session_id),
      canonical_project=excluded.canonical_project,
      title=COALESCE(excluded.title,history_sessions.title)
  `).run(session.id, source, session.sourcePath ?? null, session.parentSessionId ?? null, canonical, session.title ?? null, os.hostname());
  const alias = db.prepare('INSERT OR IGNORE INTO history_project_aliases(session_id,alias) VALUES (?,?)');
  for (const name of new Set([session.project, canonical, session.cwd, path.basename(session.cwd)])) if (name) alias.run(session.id, name);
  const entry = db.prepare(`
    INSERT INTO history_entries(session_id,entry_id,parent_id,parent_known,source_line,author,kind,role,content_chars)
    VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(session_id,entry_id) DO UPDATE SET
      parent_id=CASE WHEN excluded.parent_known=1 THEN excluded.parent_id ELSE history_entries.parent_id END,
      parent_known=MAX(history_entries.parent_known,excluded.parent_known),
      source_line=COALESCE(excluded.source_line,history_entries.source_line),
      author=CASE WHEN excluded.author='unknown' THEN history_entries.author ELSE excluded.author END,
      content_chars=COALESCE(excluded.content_chars,history_entries.content_chars)
  `);
  // Every indexed occurrence is a source alias, even when ancestry is unavailable.
  // The legacy messages table keeps its first owner and its original rowid.
  const occurrences=new Map<string,HistoryEntry>();
  for(const message of session.messages??[])occurrences.set(message.id,{
    id:message.id,parentKnown:false,kind:'message',role:message.role,contentChars:historyTextLength(message.content),
    author:message.role==='assistant'?'assistant':message.role==='system'?'system':source==='worker'?'agent':'unknown',
  });
  for(const item of session.historyEntries??[])occurrences.set(item.id,item);
  for (const item of occurrences.values()) entry.run(
    session.id, item.id, item.parentId ?? null, item.parentKnown ? 1 : 0,
    item.sourceLine ?? null, item.author, item.kind, item.role ?? null, item.contentChars ?? null,
  );
}

/** Metadata-only migration. Existing content, rowids, FTS and source transcripts stay intact. */
export function ensureHistoryMetadata(dbManager: DatabaseManager): void {
  const db = dbManager.getDb();
  const missing = db.prepare(`
    SELECT s.id,s.project,s.cwd,
      (SELECT f.path FROM session_files f WHERE f.session_id=s.id ORDER BY f.indexed_at DESC,f.path LIMIT 1) AS source_path
    FROM sessions s LEFT JOIN history_sessions h ON h.session_id=s.id
    WHERE h.session_id IS NULL
  `).all() as Array<{ id: string; project: string; cwd: string; source_path: string | null }>;
  const migrate = () => {
    for (const item of missing) saveHistoryMetadata(dbManager, { ...item, sourcePath: item.source_path ?? undefined });
    // Old metadata may predate the first available source-file stamp.
    const unmapped = db.prepare(`
      SELECT s.id,s.project,s.cwd,
        (SELECT f.path FROM session_files f WHERE f.session_id=s.id ORDER BY f.indexed_at DESC,f.path LIMIT 1) AS source_path
      FROM sessions s JOIN history_sessions h ON h.session_id=s.id
      WHERE h.source_path IS NULL AND EXISTS (SELECT 1 FROM session_files f WHERE f.session_id=s.id)
    `).all() as Array<{ id: string; project: string; cwd: string; source_path: string | null }>;
    for (const item of unmapped) saveHistoryMetadata(dbManager, { ...item, sourcePath: item.source_path ?? undefined });
  };
  if (db.transaction) db.transaction(migrate)(); else migrate();
}

export interface HistoryHydration {
  source_available: boolean;
  bytes_read: number;
  complete: boolean;
  next_byte: number;
  oversized_lines: number;
}

/**
 * Opportunistically backfill ancestry for one old source. Never load a full trace.
 * A 3 GB source costs at most maxBytes in one call. Progress is persistent, and
 * skipped oversized records remain readable from the old text index.
 */
export function hydrateHistorySource(dbManager: DatabaseManager, sessionId: string, maxBytes = 1024 * 1024): HistoryHydration {
  const db = dbManager.getDb();
  const session = db.prepare(`
    SELECT s.id,s.project,s.cwd,h.source_path,h.source_type
    FROM sessions s JOIN history_sessions h ON h.session_id=s.id WHERE s.id=?
  `).get(sessionId) as { id:string; project:string; cwd:string; source_path:string|null; source_type:HistorySource } | undefined;
  const empty = { source_available:false,bytes_read:0,complete:false,next_byte:0,oversized_lines:0 };
  if (!session?.source_path) return empty;
  let fd: number | undefined;
  try {
    const stat = fs.statSync(session.source_path);
    if (!stat.isFile()) return empty;
    const previous = db.prepare('SELECT * FROM history_source_progress WHERE path=?').get(session.source_path) as
      { size:number;mtime_ms:number;byte_offset:number;line_number:number;skip_line:number;complete:number } | undefined;
    const same = previous && previous.size <= stat.size && (previous.size < stat.size || previous.mtime_ms === Math.trunc(stat.mtimeMs));
    let offset = same ? previous.byte_offset : 0;
    let line = same ? previous.line_number : 0;
    let skipping = same ? previous.skip_line === 1 : false;
    if (offset >= stat.size) return { ...empty,source_available:true,complete:true,next_byte:offset };
    const cap = Math.max(4096,Math.min(2*1024*1024,Math.floor(maxBytes)));
    fd = fs.openSync(session.source_path,'r');
    const buffer=Buffer.alloc(Math.min(cap,stat.size-offset));
    const read=fs.readSync(fd,buffer,0,buffer.length,offset);
    const entries:HistoryEntry[]=[];
    const pendingOrigins=new Map<string,HistoryAuthor[]>();
    let consumed=0,oversized=0;
    let header:Record<string,unknown>|undefined;
    for (let cursor=0;cursor<read;cursor++) {
      if(buffer[cursor]!==10 && !(offset+read===stat.size && cursor===read-1)) continue;
      const end=buffer[cursor]===10?cursor:cursor+1;
      line++;
      if(!skipping) {
        try {
          const value=JSON.parse(buffer.subarray(consumed,end).toString('utf8').replace(/^\uFEFF/,''));
          if(value.type==='session') header=value;
          const item=parseHistoryEntry(value,session.source_type,line);
          applyHistoryInputOrigin(value,item,pendingOrigins);
          if(item) entries.push(item);
        } catch { /* malformed/truncated old records do not erase indexed content */ }
      }
      skipping=false;consumed=cursor+1;
      if(entries.length>=5000) break;
    }
    if(consumed===0 && read>0) { consumed=read;skipping=true;oversized++; }
    // Leave an ordinary partial final line for the next bounded pass.
    offset+=consumed;
    const complete=offset>=stat.size;
    const sourceType=header ? inferHistorySource(session.source_path,header) : session.source_type;
    const persist=()=>{
      saveHistoryMetadata(dbManager,{...session,sourcePath:session.source_path!,sourceType,historyEntries:entries,
        ...(typeof header?.parentSessionId==='string'?{parentSessionId:header.parentSessionId}:{})});
      db.prepare(`
        INSERT INTO history_source_progress(path,size,mtime_ms,byte_offset,line_number,skip_line,complete) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET size=excluded.size,mtime_ms=excluded.mtime_ms,byte_offset=excluded.byte_offset,
          line_number=excluded.line_number,skip_line=excluded.skip_line,complete=excluded.complete
      `).run(session.source_path,stat.size,Math.trunc(stat.mtimeMs),offset,line,skipping?1:0,complete?1:0);
    };
    if(db.transaction)db.transaction(persist)();else persist();
    return {source_available:true,bytes_read:read,complete,next_byte:offset,oversized_lines:oversized};
  } catch { return empty; }
  finally { if(fd!==undefined)try{fs.closeSync(fd);}catch{} }
}

export function applyHistoryInputOrigin(value:unknown,entry:HistoryEntry|undefined,pending:Map<string,HistoryAuthor[]>):void {
  const data=record(value);
  if(!data)return;
  if(data.type==='custom'&&data.customType==='history-input-origin'){
    const note=record(data.data);
    if(note?.version===1&&typeof note.fingerprint==='string'&&['human','agent','unknown'].includes(String(note.author))){
      const queue=pending.get(note.fingerprint)??[];
      queue.push(note.author as HistoryAuthor);pending.set(note.fingerprint,queue);
      if(pending.size>128)pending.delete(pending.keys().next().value!);
    }
    return;
  }
  if(!entry||entry.role!=='user')return;
  const message=record(data.message);
  const content=message?.content;
  const text=typeof content==='string'?content:Array.isArray(content)?content.map(part=>{const block=record(part);return block?.type==='text'&&typeof block.text==='string'?block.text:'';}).filter(Boolean).join('\n'):'';
  const key=createHash('sha256').update(text.trim()).digest('hex');
  const queue=pending.get(key);
  if(queue?.length){
    const origin=queue.shift()!;
    if(entry.author==='unknown')entry.author=origin;
    if(!queue.length)pending.delete(key);
  }
}

/**
 * A fork may have been indexed before its main source. Prefer a known non-worker
 * occurrence for discovery, without moving the legacy row or invalidating IDs.
 * Scoped reads accept any recorded occurrence, including the original owner.
 */
export function historyMessageJoins(scoped=false):string {
  const occurrence=`EXISTS(SELECT 1 FROM history_entries shared
    WHERE shared.session_id=s.id AND shared.entry_id=m.id AND shared.kind='message' AND shared.role=m.role)`;
  const preferred=`CASE WHEN (SELECT source_type FROM history_sessions WHERE session_id=m.session_id)='worker'
    THEN COALESCE((SELECT shared.session_id FROM history_entries shared
      JOIN history_sessions origin ON origin.session_id=shared.session_id
      WHERE shared.entry_id=m.id AND shared.kind='message' AND shared.role=m.role AND origin.source_type!='worker'
      ORDER BY (origin.source_type='main') DESC,shared.session_id LIMIT 1),m.session_id)
    ELSE m.session_id END`;
  return `FROM messages m JOIN sessions s ON ${scoped?`(s.id=m.session_id OR ${occurrence})`:`s.id=(${preferred})`}
    LEFT JOIN history_sessions h ON h.session_id=s.id
    LEFT JOIN history_entries e ON e.session_id=s.id AND e.entry_id=m.id`;
}

const historySourceStampKey=(file:string)=>'history-source:v1:'+createHash('sha256').update(file).digest('hex');

/** A matching old content catalog is not proof that provenance was backfilled. */
export function historySourceMetadataMatches(dbManager:DatabaseManager,file:string,size:number,mtimeMs:number):boolean {
  const row=dbManager.getDb().prepare('SELECT value FROM extension_metadata WHERE key=?').get(historySourceStampKey(file)) as {value:string}|undefined;
  return row?.value===size+':'+mtimeMs;
}

export function markHistorySourceIndexed(dbManager:DatabaseManager,file:string,size:number,mtimeMs:number):void {
  dbManager.getDb().prepare('INSERT INTO extension_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(historySourceStampKey(file),size+':'+mtimeMs);
}
