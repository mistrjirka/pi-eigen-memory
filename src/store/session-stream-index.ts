import { historyTextLength } from './history-text.js';
import fs from 'node:fs';
import {open} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import type {DatabaseManager} from './db.js';
import {getSessionFiles,isSessionFile,type ParsedSession} from './session-parser.js';
import {indexSession,parseMessageEntry,upsertSessionFileMetadata,deferSessionFile,type BulkIndexResult} from './session-indexer.js';
import {inferHistorySource,historySourceMetadataMatches,parseHistoryEntry,applyHistoryInputOrigin,type HistoryAuthor} from './history-provenance.js';

interface StreamState {
  version:1;size:number;mtime:number;offset:number;line:number;skipping:boolean;skippedText:number;skipRole?:string;
  header?:Omit<ParsedSession,'messages'|'historyEntries'>;
  origins?:Array<[string,HistoryAuthor[]]>;
}
export interface StreamIndexResult {
  sessionId?:string;messagesIndexed:number;bytesRead:number;indexedBytes:number;totalBytes:number;
  complete:boolean;skippedTextRecords:number;errors:string[];
}
export interface StreamIndexOptions {maxBytes?:number;maxRecordBytes?:number;signal?:AbortSignal;}
const MAX_PASS_BYTES=64*1024*1024;
const MAX_RECORD_BYTES=2*1024*1024;
const CHUNK_BYTES=64*1024;
const stateKey=(file:string)=>'history-stream:v1:'+createHash('sha256').update(file).digest('hex');

/** Read one bounded portion of a source, retaining only one capped JSON record. */
export async function indexSessionFileStreamed(dbManager:DatabaseManager,file:string,options:StreamIndexOptions={}):Promise<StreamIndexResult>{
  const db=dbManager.getDb(),stat=fs.statSync(file);
  const maxBytes=Math.max(4096,Math.min(256*1024*1024,options.maxBytes??MAX_PASS_BYTES));
  const maxRecord=Math.max(1024,Math.min(options.maxRecordBytes??MAX_RECORD_BYTES,maxBytes/2));
  const key=stateKey(file);
  const saved=db.prepare('SELECT value FROM extension_metadata WHERE key=?').get(key) as {value:string}|undefined;
  let previous:StreamState|undefined;
  try{previous=saved?JSON.parse(saved.value):undefined;}catch{}
  const usable=previous?.version===1&&previous.size<=stat.size&&(previous.size<stat.size||previous.mtime===Math.trunc(stat.mtimeMs));
  const state:StreamState=usable?previous!:{version:1,size:stat.size,mtime:Math.trunc(stat.mtimeMs),offset:0,line:0,skipping:false,skippedText:0};
  state.size=stat.size;state.mtime=Math.trunc(stat.mtimeMs);
  const result:StreamIndexResult={messagesIndexed:0,bytesRead:0,indexedBytes:state.offset,totalBytes:stat.size,complete:false,skippedTextRecords:state.skippedText,errors:[]};
  const origins=new Map<string,HistoryAuthor[]>(state.origins??[]);
  let messages:ParsedSession['messages']=[],entries:NonNullable<ParsedSession['historyEntries']>=[];
  let batchChars=0;
  const flush=()=>{
    if(!state.header)return;
    const value=indexSession(dbManager,{...state.header,messages,historyEntries:entries});
    result.messagesIndexed+=value.messagesIndexed;result.sessionId=value.sessionId;
    messages=[];entries=[];batchChars=0;
  };
  const consume=(line:Buffer)=>{
    if(!line.length)return;
    let value:any;
    try{value=JSON.parse(line.toString('utf8').replace(/^\uFEFF/,''));}
    catch{state.skippedText++;if(result.errors.length<3)result.errors.push('Invalid JSON at source line '+state.line);return;}
    if(value.type==='session'){
      if(typeof value.id!=='string'||typeof value.cwd!=='string'||typeof value.timestamp!=='string'){
        if(result.errors.length<3)result.errors.push('Invalid session header');return;
      }
      state.header={id:value.id,project:value.cwd.split('/').pop()||value.cwd,cwd:value.cwd,startedAt:value.timestamp,endedAt:null,
        sourcePath:file,sourceType:inferHistorySource(file,value),
        ...(typeof value.parentSessionId==='string'?{parentSessionId:value.parentSessionId}:{})};
    }
    if(!state.header)return;
    const entry=parseHistoryEntry(value,state.header.sourceType,state.line);
    applyHistoryInputOrigin(value,entry,origins);
    if(entry)entries.push(entry);
    const message=parseMessageEntry(value);
    if(message){messages.push(message);batchChars+=message.content.length;if(entry)entry.contentChars=historyTextLength(message.content);}
    if(messages.length>=100||entries.length>=500||batchChars>=512*1024)flush();
  };
  deferSessionFile(dbManager,file,stat.size,'streaming import incomplete');
  let position=state.offset,committed=state.offset,lineStart=state.offset;
  let pieces:Buffer[]=[],lineBytes=0,prefix='';
  let skipping=state.skipping;
  if(skipping&&state.skipRole)prefix=JSON.stringify({role:state.skipRole});
  const fd=await open(file,'r');
  try{
    while(position<stat.size&&result.bytesRead<maxBytes&&!options.signal?.aborted){
      const size=Math.min(CHUNK_BYTES,stat.size-position,maxBytes-result.bytesRead);
      const buffer=Buffer.alloc(size);
      const read=(await fd.read(buffer,0,size,position)).bytesRead;
      if(!read)break;
      result.bytesRead+=read;
      let start=0;
      for(let i=0;i<read;i++){
        if(buffer[i]!==10)continue;
        const part=buffer.subarray(start,i);
        if(!skipping){
          lineBytes+=part.length;
          if(!prefix)prefix=part.subarray(0,512).toString('utf8');
          if(lineBytes>maxRecord){skipping=true;pieces=[];}
          else pieces.push(part);
        }
        state.line++;
        if(skipping){
          // Tool-result records were never part of the text index. Other
          // oversized records are reported as missing coverage, never silently lost.
          if(!/"role"\s*:\s*"toolResult"/.test(prefix))state.skippedText++;
        }else consume(Buffer.concat(pieces,lineBytes));
        pieces=[];lineBytes=0;prefix='';skipping=false;
        committed=position+i+1;lineStart=committed;start=i+1;
      }
      if(start<read){
        const part=buffer.subarray(start,read);
        if(!prefix)prefix=part.subarray(0,512).toString('utf8');
        if(!skipping){
          lineBytes+=part.length;
          if(lineBytes>maxRecord){skipping=true;pieces=[];}
          else pieces.push(part);
        }
      }
      position+=read;
    }
    if(position===stat.size&&(pieces.length||skipping)){
      if(skipping){
        state.line++;if(!/"role"\s*:\s*"toolResult"/.test(prefix))state.skippedText++;
        committed=position;skipping=false;
      }else{
        const last=Buffer.concat(pieces,lineBytes);
        try{
          JSON.parse(last.toString('utf8').replace(/^\uFEFF/,''));
          state.line++;consume(last);committed=position;
        }catch{
          committed=lineStart;
          if(result.errors.length<3)result.errors.push('Incomplete or invalid final record; source position retained for retry.');
        }
      }
    }else if(skipping){
      // Resume skipping a record larger than the cap without retaining its bytes.
      committed=position;
    }else{
      // Reread at most one partial capped record next pass.
      committed=lineStart;
    }
    flush();
    if(!state.header&&position===stat.size)result.errors.push('No valid session header found.');
    state.offset=committed;state.skipping=skipping;state.origins=[...origins];
    state.skipRole=skipping?prefix.match(/"role"\s*:\s*"(user|assistant|system|toolResult)"/)?.[1]:undefined;
    result.indexedBytes=committed;result.complete=committed>=stat.size&&!!state.header;
    result.skippedTextRecords=state.skippedText;
    db.prepare('INSERT INTO extension_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(state));
    if(result.complete&&state.header){
      upsertSessionFileMetadata(dbManager,file,state.header.id,{path:file,size:stat.size,mtimeMs:Math.trunc(stat.mtimeMs)});
    }
    if(result.complete&&!state.skippedText&&!result.errors.length){
      db.prepare('DELETE FROM history_index_pending WHERE path=?').run(file);
    }else{
      db.prepare('UPDATE history_index_pending SET reason=?,indexed_bytes=?,total_bytes=?,skipped_records=? WHERE path=?')
        .run(result.complete?'oversized or invalid text records':'streaming import incomplete',committed,stat.size,state.skippedText+result.errors.length,file);
    }
    return result;
  }finally{await fd.close();}
}

export interface StreamAllOptions {
  retentionCutoffMs?:number;
  excludeDirs?:string[];
  maxTotalBytes?:number;
  maxFileBytes?:number;
  signal?:AbortSignal;
  onProgress?:(file:string,result:StreamIndexResult)=>void;
}

/** Explicit command: one bounded resumable pass, not an all-files memory load. */
export async function indexAllSessionsStreamed(dbManager:DatabaseManager,sessionsDir:string,options:StreamAllOptions={}):Promise<BulkIndexResult>{
  const db=dbManager.getDb();
  const result:BulkIndexResult={sessionsProcessed:0,sessionsIndexed:0,sessionsSkipped:0,messagesIndexed:0,errors:[]};
  let remaining=Math.max(4096,options.maxTotalBytes??256*1024*1024);
  const files=getSessionFiles(sessionsDir,undefined,options.excludeDirs).map(file=>({file,stat:fs.statSync(file)})).sort((a,b)=>b.stat.mtimeMs-a.stat.mtimeMs);
  for(const {file,stat} of files){
    if(options.retentionCutoffMs&&stat.mtimeMs<options.retentionCutoffMs){result.expiredSkipped=(result.expiredSkipped??0)+1;continue;}
    const stored=db.prepare('SELECT size,mtime_ms FROM session_files WHERE path=?').get(file) as {size:number;mtime_ms:number}|undefined;
    if(stored?.size===stat.size&&stored.mtime_ms===Math.trunc(stat.mtimeMs)&&historySourceMetadataMatches(dbManager,file,stat.size,Math.trunc(stat.mtimeMs))){result.sessionsSkipped++;continue;}
    if(!isSessionFile(file)){result.nonSessionSkipped=(result.nonSessionSkipped??0)+1;continue;}
    if(remaining<4096||options.signal?.aborted){
      result.reachedLimit=true;result.sessionsDeferred=(result.sessionsDeferred??0)+1;result.deferredBytes=(result.deferredBytes??0)+stat.size;
      deferSessionFile(dbManager,file,stat.size,'explicit import pass budget');continue;
    }
    try{
      const pass=await indexSessionFileStreamed(dbManager,file,{maxBytes:Math.min(remaining,options.maxFileBytes??MAX_PASS_BYTES),signal:options.signal});
      result.sessionsProcessed++;result.messagesIndexed+=pass.messagesIndexed;remaining-=pass.bytesRead;
      if(pass.messagesIndexed)result.sessionsIndexed++;else result.sessionsSkipped++;
      result.errors.push(...pass.errors.map(error=>file+': '+error));
      result.oversizedRecords=(result.oversizedRecords??0)+pass.skippedTextRecords;
      if(!pass.complete){result.reachedLimit=true;result.sessionsDeferred=(result.sessionsDeferred??0)+1;result.deferredBytes=(result.deferredBytes??0)+Math.max(0,pass.totalBytes-pass.indexedBytes);}
      options.onProgress?.(file,pass);
    }catch(error){result.errors.push(file+': '+String(error));}
  }
  return result;
}
