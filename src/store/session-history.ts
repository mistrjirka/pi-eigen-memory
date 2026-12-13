import { createHash } from 'node:crypto';
import type { DatabaseManager } from './db.js';
import { historyTextLength, historyTextPrefix } from './history-text.js';
import { ensureHistoryMetadata, hydrateHistorySource, historyMessageJoins, type HistoryAuthor, type HistorySource } from './history-provenance.js';
import { normalizeFts5Query, normalizeNaturalLanguageFts5Query, buildFallbackFts5Query, collectLikeTerms, hasExplicitFts5Operator, isFts5QueryError } from './fts-query.js';

export interface HistoryQuery {
  action?: 'list' | 'search';
  query?: string;
  role?: 'user' | 'assistant' | 'all';
  from?: string;
  to?: string;
  project?: string;
  session_id?: string;
  include_workers?: boolean;
  order?: 'newest' | 'oldest' | 'relevance';
  limit?: number;
  cursor?: string;
  snippet_chars?: number;
  max_chars?: number;
}
export interface HistoryMessage {
  session_id: string;
  entry_id: string;
  project: string;
  cwd: string;
  timestamp: string;
  role: string;
  author: HistoryAuthor;
  source_type: HistorySource;
  source_path: string | null;
  source_line: number | null;
  parent_id: string | null;
  ancestry_known: boolean;
  content: string;
  content_chars: number;
  offset: number;
  truncated: boolean;
  reference: string;
}
export interface HistoryPage {
  messages: HistoryMessage[];
  next_cursor: string | null;
  coverage: { indexed_messages: number; snapshot_rowid: number; scope: string; match_mode?: string; pending_files?: number; pending_bytes?: number; skipped_records?: number };
}
interface HistoryRow {
  row_id:number;time_key:number;entry_id:string;session_id:string;project:string;cwd:string;timestamp:string;role:string;
  author:HistoryAuthor;source_type:HistorySource;source_path:string|null;source_line:number|null;
  parent_id:string|null;parent_known:number;content:string;content_chars:number;excerpt_start:number;score:number;
}
interface Cursor { v:1; signature:string;snapshot:number;timestamp:string;time:number;row:number;score:number; }

const COLUMNS = `
  m.rowid AS row_id,m.id AS entry_id,s.id AS session_id,
  COALESCE(h.canonical_project,s.project) AS project,s.cwd,m.timestamp,COALESCE(julianday(m.timestamp),-1000000000) AS time_key,m.role,
  CASE WHEN e.author IS NOT NULL AND e.author!='unknown' THEN e.author
       WHEN m.role='assistant' THEN 'assistant' WHEN m.role='system' THEN 'system'
       WHEN h.source_type='worker' THEN 'agent' ELSE 'unknown' END AS author,
  COALESCE(h.source_type,'unknown') AS source_type,h.source_path,e.source_line,e.parent_id,
  COALESCE(e.parent_known,0) AS parent_known
`;

function bound(value:number|undefined,fallback:number,min:number,max:number):number {
  if(value===undefined)return fallback;
  if(!Number.isFinite(value)||!Number.isInteger(value)||value<min||value>max)throw new Error('Use integer limits within the documented bounds.');
  return value;
}
function boundary(value:string|undefined,end=false):string|undefined {
  if(value===undefined)return undefined;
  const source=/^\d{4}-\d{2}-\d{2}$/.test(value)?value+(end?'T23:59:59.999Z':'T00:00:00.000Z'):value;
  const date=new Date(source);
  if(!Number.isFinite(date.getTime()))throw new Error('from/to must be ISO dates or timestamps.');
  if(/^\d{4}-\d{2}-\d{2}$/.test(value)&&date.toISOString().slice(0,10)!==value)throw new Error('Invalid calendar date.');
  return date.toISOString();
}
function signature(value:unknown):string {return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);}
function decodeCursor(value:string|undefined,expected:string):Cursor|undefined {
  if(!value)return undefined;
  if(value.length>2048)throw new Error('Invalid history cursor.');
  try {
    const data=JSON.parse(Buffer.from(value,'base64url').toString('utf8')) as Cursor;
    if(data.v!==1||data.signature!==expected||!Number.isSafeInteger(data.snapshot)||data.snapshot<0||
       !Number.isSafeInteger(data.row)||!Number.isFinite(data.time)||!Number.isFinite(data.score)||typeof data.timestamp!=='string')throw new Error();
    return data;
  }catch{throw new Error('Invalid history cursor or changed filters. Start a new listing.');}
}
function termsFor(query:string):string[] {
  return [...new Set(collectLikeTerms(query).map(x=>x.toLowerCase()))].filter(Boolean).slice(0,12);
}
function rowMessage(row:HistoryRow):HistoryMessage {
  return {session_id:row.session_id,entry_id:row.entry_id,project:row.project,cwd:row.cwd,timestamp:row.timestamp,
    role:row.role,author:row.author,source_type:row.source_type,source_path:row.source_path??null,
    source_line:row.source_line??null,parent_id:row.parent_id??null,ancestry_known:row.parent_known===1,
    content:row.content,content_chars:row.content_chars,offset:Math.max(0,row.excerpt_start-1),
    truncated:row.excerpt_start>1||historyTextLength(row.content)<row.content_chars,
    reference:row.session_id+'/'+row.entry_id};
}
interface Match { sql:string;params:unknown[];mode:string; }

/** Indexed retrieval. No transcript read is needed to list or search old chats. */
export function querySessionHistory(dbManager:DatabaseManager,options:HistoryQuery={}):HistoryPage {
  ensureHistoryMetadata(dbManager);
  const db=dbManager.getDb();
  const joins=historyMessageJoins(!!options.session_id);
  const action=options.action??(options.query?'search':'list');
  const query=options.query?.trim()??'';
  if(action==='search'&&!query)throw new Error('query is required for search; use action=list to browse without keywords.');
  if(query.length>2000)throw new Error('query must be at most 2000 characters.');
  const from=boundary(options.from),to=boundary(options.to,true);
  if(from&&to&&from>to)throw new Error('from must be before to.');
  const role=options.role??'user',order=options.order??(action==='search'?'relevance':'newest');
  const limit=bound(options.limit,20,1,50),snippet=bound(options.snippet_chars,600,80,4000);
  const fingerprint=signature({action,query,role,order,from,to,project:options.project,session:options.session_id,workers:!!options.include_workers});
  const cursor=decodeCursor(options.cursor,fingerprint);
  const stats=db.prepare('SELECT COALESCE(MAX(rowid),0) AS last,COUNT(*) AS count FROM messages').get() as {last:number;count:number};
  const snapshot=cursor?.snapshot??stats.last;
  const filters=['m.rowid<=?'],params:unknown[]=[snapshot];
  if(role!=='all'){filters.push('m.role=?');params.push(role);}
  if(from){filters.push('julianday(m.timestamp)>=julianday(?)');params.push(from);}
  if(to){filters.push('julianday(m.timestamp)<=julianday(?)');params.push(to);}
  if(options.project){filters.push('(s.project=? OR EXISTS(SELECT 1 FROM history_project_aliases a WHERE a.session_id=s.id AND a.alias=?))');params.push(options.project,options.project);}
  if(options.session_id){filters.push('s.id=?');params.push(options.session_id);}
  if(!options.include_workers){
    filters.push("COALESCE(h.source_type,'unknown')!='worker'");
    filters.push("(m.role!='user' OR COALESCE(e.author,'unknown') NOT IN ('agent','system'))");
  }
  const baseWhere=filters.join(' AND ');
  let match:Match={sql:'1',params:[],mode:'list'};
  if(action==='search'){
    const tryFts=(text:string,mode:string):Match|undefined=>{
      if(!text)return undefined;
      try{
        const sql='m.rowid IN (SELECT rowid FROM message_fts WHERE message_fts MATCH ?)';
        const hit=db.prepare('SELECT 1 '+joins+' WHERE '+baseWhere+' AND '+sql+' LIMIT 1').get(...params,text);
        return hit?{sql,params:[text],mode}:undefined;
      }catch(error){if(!isFts5QueryError(error))throw error;return undefined;}
    };
    const exact=normalizeFts5Query(query);
    match=tryFts(exact,'exact')??{sql:'0',params:[],mode:'exact'};
    if(match.sql==='0'){
      if(hasExplicitFts5Operator(query)){
        // A valid operator query keeps its semantics even when it matches no rows.
        let invalid=false;
        try{db.prepare('SELECT rowid FROM message_fts WHERE message_fts MATCH ? LIMIT 1').get(exact);}
        catch(error){if(!isFts5QueryError(error))throw error;invalid=true;}
        if(invalid)match=tryFts(normalizeNaturalLanguageFts5Query(query),'normalized')??match;
      }else match=tryFts(buildFallbackFts5Query(query)??'','relaxed')??match;
    }
    if(match.sql==='0'&&!hasExplicitFts5Operator(query)){
      const terms=termsFor(query);
      if(terms.length)match={sql:'('+terms.map(()=>"m.content LIKE ? ESCAPE '\\'").join(' OR ')+')',
        params:terms.map(t=>'%'+t.replace(/[\\%_]/g,'\\$&')+'%'),mode:'literal'};
    }
  }
  const terms=action==='search'?termsFor(query):[];
  // A deterministic relevance score keeps pagination stable when new chats arrive.
  // Subject coverage and exact wording outrank freshness; concise matches win ties.
  const rankParams:unknown[]=[];
  let rank='0';
  if(terms.length){
    rank=terms.map(t=>{rankParams.push(t);return 'CASE WHEN instr(lower(m.content),?)>0 THEN 10 ELSE 0 END';}).join('+');
    rankParams.push(query.toLowerCase());
    rank='('+rank+'+CASE WHEN instr(lower(m.content),?)>0 THEN 20 ELSE 0 END+1.0/(1.0+length(m.content)/1000.0))';
  }
  const positionParams:unknown[]=[];
  let start='1';
  if(terms.length){
    const needles=[query.toLowerCase(),...terms.slice().sort((a,b)=>b.length-a.length)];
    positionParams.push(...needles,Math.min(160,Math.floor(snippet/3)));
    start='MAX(1,COALESCE('+needles.map(()=> 'NULLIF(instr(lower(m.content),?),0)').join(',')+',1)-?)';
  }
  const asc=order==='oldest';
  const sort=order==='relevance'?'hits.score DESC,hits.time_key DESC,hits.row_id DESC':`hits.time_key ${asc?'ASC':'DESC'},hits.row_id ${asc?'ASC':'DESC'}`;
  let pageFilter='1';const pageParams:unknown[]=[];
  if(cursor){
    const comparator=asc?'>':'<';
    const chronology=`(hits.time_key ${comparator} ? OR (hits.time_key=? AND hits.row_id ${comparator} ?))`;
    if(order==='relevance'){pageFilter='(hits.score<? OR (hits.score=? AND '+chronology+'))';pageParams.push(cursor.score,cursor.score);}
    else pageFilter=chronology;
    pageParams.push(cursor.time,cursor.time,cursor.row);
  }
  const rows=db.prepare(`
    WITH hits AS (
      SELECT ${COLUMNS},${rank} AS score,${start} AS excerpt_start,length(m.content) AS content_chars
      ${joins} WHERE ${baseWhere} AND ${match.sql}
    )
    SELECT hits.*,substr(m.content,hits.excerpt_start,?) AS content
    FROM hits JOIN messages m ON m.rowid=hits.row_id
    WHERE ${pageFilter} ORDER BY ${sort} LIMIT ?
  `).all(...rankParams,...positionParams,...params,...match.params,snippet,...pageParams,limit+1) as HistoryRow[];
  const outputBudget=bound(options.max_chars,20000,1000,50000);
  const pending=db.prepare('SELECT COUNT(*) AS files,COALESCE(SUM(MAX(0,total_bytes-indexed_bytes)),0) AS bytes,COALESCE(SUM(skipped_records),0) AS skipped FROM history_index_pending').get() as {files:number;bytes:number;skipped:number};
  const page=(selected:HistoryRow[]):HistoryPage=>{
    const last=selected.at(-1),more=rows.length>selected.length;
    const next=more&&last?Buffer.from(JSON.stringify({v:1,signature:fingerprint,snapshot,timestamp:last.timestamp,time:last.time_key,row:last.row_id,score:last.score} satisfies Cursor)).toString('base64url'):null;
    return {messages:selected.map(rowMessage),next_cursor:next,coverage:{indexed_messages:stats.count,snapshot_rowid:snapshot,scope:'Local indexed chats; unindexed files are not included. Old main-chat authors may be unknown.',match_mode:match.mode,pending_files:pending.files,pending_bytes:pending.bytes,skipped_records:pending.skipped}};
  };
  // Measure the actual serialized result, including escaped text, source paths,
  // pending coverage and the cursor. A fixed metadata reserve is not sufficient.
  const shown:HistoryRow[]=[];
  for(const row of rows.slice(0,limit)){
    if(JSON.stringify(page([...shown,row])).length<=outputBudget){shown.push(row);continue;}
    if(!shown.length){
      let low=0,high=historyTextLength(row.content);
      while(low<high){
        const middle=Math.ceil((low+high)/2);
        if(JSON.stringify(page([{...row,content:historyTextPrefix(row.content,middle)}])).length<=outputBudget)low=middle;
        else high=middle-1;
      }
      const reduced={...row,content:historyTextPrefix(row.content,low)};
      if((!low&&row.content)||JSON.stringify(page([reduced])).length>outputBudget)throw new Error('Message metadata exceeds max_chars; increase the output budget.');
      shown.push(reduced);
    }
    break;
  }
  return page(shown);
}

export interface HistoryRead {
  session_id:string;
  entry_id:string;
  before?:number;
  after?:number;
  offset?:number;
  max_chars?:number;
  hydrate?:boolean;
}
export interface HistoryReadResult {
  message:HistoryMessage;
  before:HistoryMessage[];
  after:HistoryMessage[];
  next_offset:number|null;
  context_kind:'branch'|'chronological';
  branch_ambiguous:boolean;
  indexed_text_truncated:boolean;
  source_backfill?:ReturnType<typeof hydrateHistorySource>;
}

export function readSessionHistory(dbManager:DatabaseManager,options:HistoryRead):HistoryReadResult {
  ensureHistoryMetadata(dbManager);
  const db=dbManager.getDb();
  const joins=historyMessageJoins(true);
  const before=bound(options.before,2,0,10),after=bound(options.after,2,0,10);
  const offset=bound(options.offset,0,0,Number.MAX_SAFE_INTEGER),budget=bound(options.max_chars,10000,400,20000);
  const get=(id:string,start=0,size=4000):HistoryRow|undefined=>db.prepare(`
    SELECT ${COLUMNS},substr(m.content,?,?) AS content,length(m.content) AS content_chars,? AS excerpt_start,0 AS score
    ${joins} WHERE s.id=? AND m.id=?
  `).get(start+1,size,start+1,options.session_id,id) as HistoryRow|undefined;
  let target=get(options.entry_id,offset,budget);
  if(!target)throw new Error('Message not found in the indexed session.');
  const sourceBackfill=options.hydrate!==false&&!target.parent_known?hydrateHistorySource(dbManager,options.session_id):undefined;
  target=get(options.entry_id,offset,budget)!;
  const previous:HistoryRow[]=[],following:HistoryRow[]=[];
  let ambiguous=false;
  const branch=target.parent_known===1;
  if(branch){
    const seen=new Set<string>([target.entry_id]);let current=target.entry_id;
    for(let hops=0;hops<2000&&previous.length<before;hops++){
      const entry=db.prepare('SELECT parent_id,parent_known FROM history_entries WHERE session_id=? AND entry_id=?').get(options.session_id,current) as {parent_id:string|null;parent_known:number}|undefined;
      if(!entry?.parent_known||!entry.parent_id||seen.has(entry.parent_id))break;
      current=entry.parent_id;seen.add(current);
      const message=get(current);if(message)previous.push(message);
    }
    current=target.entry_id;
    for(let hops=0;hops<2000&&following.length<after;hops++){
      const children=db.prepare('SELECT entry_id FROM history_entries WHERE session_id=? AND parent_id=? LIMIT 2').all(options.session_id,current) as Array<{entry_id:string}>;
      if(children.length!==1){ambiguous=children.length>1;break;}
      current=children[0].entry_id;if(seen.has(current))break;seen.add(current);
      const message=get(current);if(message)following.push(message);
    }
    previous.reverse();
  }else{
    const nearby=(direction:'before'|'after',count:number)=>{
      const cmp=direction==='before'?'<':'>',sort=direction==='before'?'DESC':'ASC';
      const ids=db.prepare(`SELECT m.id ${joins} WHERE s.id=? AND (julianday(m.timestamp) ${cmp} julianday(?) OR(julianday(m.timestamp)=julianday(?) AND m.rowid ${cmp} ?)) ORDER BY julianday(m.timestamp) ${sort},m.rowid ${sort} LIMIT ?`)
        .all(options.session_id,target!.timestamp,target!.timestamp,target!.row_id,count) as Array<{id:string}>;
      return ids.map(x=>get(x.id)!).filter(Boolean);
    };
    previous.push(...nearby('before',before).reverse());following.push(...nearby('after',after));
  }
  // Favor the selected message; neighboring context shares the remaining text budget.
  const contextCount=previous.length+following.length;
  const selectedBudget=contextCount?Math.max(200,Math.floor(budget*.7)):budget;
  const message=rowMessage(get(options.entry_id,offset,selectedBudget)!);
  const selectedLength=historyTextLength(message.content);
  const remaining=Math.max(0,budget-selectedLength);
  const perContext=contextCount?Math.floor(remaining/contextCount):0;
  const trim=(row:HistoryRow)=>rowMessage({...row,content:historyTextPrefix(row.content,perContext)});
  const notice=db.prepare("SELECT instr(content, char(10)||'... (truncated,')>0 AS truncated FROM messages WHERE id=?")
    .get(options.entry_id) as {truncated:number};
  return {message,before:previous.map(trim),after:following.map(trim),
    next_offset:offset+selectedLength<message.content_chars?offset+selectedLength:null,
    context_kind:branch?'branch':'chronological',branch_ambiguous:ambiguous,indexed_text_truncated:!!notice.truncated,
    ...(sourceBackfill?{source_backfill:sourceBackfill}:{})};
}

/** Prefix/suffix-free content slice around the actual match. */
export function centeredHistorySnippet(content:string,query:string,maxChars:number):{text:string;offset:number;truncated:boolean} {
  const lower=content.toLowerCase();
  const terms=[query.toLowerCase(),...termsFor(query).sort((a,b)=>b.length-a.length)];
  let position=0;
  for(const term of terms){const found=lower.indexOf(term);if(term&&found>=0){position=found;break;}}
  const offset=Math.max(0,position-Math.min(160,Math.floor(maxChars/3)));
  const text=content.slice(offset,offset+maxChars);
  return {text,offset,truncated:offset>0||offset+text.length<content.length};
}
