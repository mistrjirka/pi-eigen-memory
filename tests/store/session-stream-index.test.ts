import {describe,it,beforeEach,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';
import {DatabaseManager} from '../../src/store/db.js';
import {indexChangedSessions,indexSession} from '../../src/store/session-indexer.js';
import {parseSessionFile} from '../../src/store/session-parser.js';
import {indexSessionFileStreamed,indexAllSessionsStreamed} from '../../src/store/session-stream-index.js';
import {querySessionHistory,readSessionHistory} from '../../src/store/session-history.js';

describe('bounded legacy session import',()=>{
  let dir:string,manager:DatabaseManager,root:string;
  beforeEach(()=>{dir=fs.mkdtempSync(path.join(os.tmpdir(),'stream-history-'));root=path.join(dir,'sessions');fs.mkdirSync(root);manager=new DatabaseManager(path.join(dir,'memory'));manager.setQuickCheckOnOpen(false);});
  afterEach(()=>{manager.close();fs.rmSync(dir,{recursive:true,force:true});});
  function file(name:string,records:unknown[]):string{
    const target=path.join(root,name+'.jsonl');fs.writeFileSync(target,records.map(x=>JSON.stringify(x)).join('\n')+'\n');return target;
  }
  const header={type:'session',version:3,id:'s',cwd:'/work/renderer',timestamp:'2026-12-01T10:00:00Z'};
  const record=(id:string,text:string,role='user')=>({type:'message',id,parentId:null,timestamp:'2026-12-01T10:01:00Z',message:{role,content:[{type:'text',text}]}});

  it('defers a 3.7 GB source during startup while preserving access to its already indexed messages',()=>{
    const source=file('huge',[header,record('old','Existing source text.')]);fs.truncateSync(source,3_700_000_000);
    indexSession(manager,{id:'s',project:'renderer',cwd:'/work/renderer',startedAt:header.timestamp,endedAt:null,sourcePath:source,messages:[{id:'old',role:'user',content:'Existing source text.',timestamp:'2026-12-01T10:01:00Z'}]});
    const result=indexChangedSessions(manager,root);
    assert.equal(result.sessionsDeferred,1);assert.equal(result.reachedLimit,true);
    const page=querySessionHistory(manager,{action:'search',query:'Existing source'});
    assert.equal(page.messages[0].entry_id,'old');assert.equal(page.coverage.pending_files,1);
    assert.ok(page.coverage.pending_bytes!>=3_700_000_000);
    assert.throws(()=>parseSessionFile(source),/synchronous parse limit/);
  });

  it('enforces a total byte budget even when each file is under the per-file cap',()=>{
    for(let i=0;i<3;i++)file('small'+i,[{...header,id:'s'+i},record('m'+i,'a'.repeat(6000))]);
    const result=indexChangedSessions(manager,root,{maxBytesToParse:8000});
    assert.equal(result.sessionsProcessed,1);assert.equal(result.sessionsDeferred,2);
  });

  it('resumes streaming old records across bounded passes without duplicates or source modification',async()=>{
    const records=[header,...Array.from({length:80},(_,i)=>record('m'+i,'original reply '+i+' '+('x'.repeat(250))))];
    const source=file('stream',records),original=fs.readFileSync(source),stat=fs.statSync(source);
    let complete=false,passes=0;
    while(!complete){
      const result=await indexSessionFileStreamed(manager,source,{maxBytes:4096});
      assert.ok(result.bytesRead<=4096);complete=result.complete;passes++;assert.ok(passes<30);
    }
    assert.ok(passes>1);
    assert.equal(manager.getStats().messages,80);
    const page=querySessionHistory(manager,{action:'list',limit:50,snippet_chars:100,max_chars:50000});
    assert.equal(page.messages.length,50);assert.equal(page.coverage.pending_files,0);
    const read=readSessionHistory(manager,{session_id:'s',entry_id:'m40',before:0,after:0,hydrate:false});
    assert.match(read.message.content,/original reply 40/);
    assert.equal(read.message.source_line,42);
    const again=await indexSessionFileStreamed(manager,source,{maxBytes:4096});
    assert.equal(again.bytesRead,0);assert.equal(again.messagesIndexed,0);
    assert.deepEqual(fs.readFileSync(source),original);assert.equal(fs.statSync(source).mtimeMs,stat.mtimeMs);
  });

  it('streams past a large tool output without buffering it and indexes the following user answer',async()=>{
    const source=file('tool',[header,record('q','Question.'),record('tool','x'.repeat(20000),'toolResult'),record('answer','Use all four.')]);
    let complete=false,iterations=0;
    while(!complete){const result=await indexSessionFileStreamed(manager,source,{maxBytes:8192,maxRecordBytes:1024});complete=result.complete;assert.ok(result.bytesRead<=8192);assert.ok(++iterations<20);}
    assert.equal(manager.getStats().messages,2);
    const page=querySessionHistory(manager,{action:'search',query:'all four'});
    assert.equal(page.messages[0].entry_id,'answer');assert.equal(page.coverage.skipped_records,0);
  });

  it('reports an oversized text record as missing coverage while retaining subsequent messages',async()=>{
    const source=file('large-text',[header,record('oversize','x'.repeat(9000)),record('answer','The next answer.')]);
    let complete=false;
    for(let i=0;i<10&&!complete;i++){const result=await indexSessionFileStreamed(manager,source,{maxBytes:4096,maxRecordBytes:1024});complete=result.complete;}
    assert.equal(complete,true);
    const page=querySessionHistory(manager,{action:'list'});
    assert.equal(page.messages[0].entry_id,'answer');assert.ok(page.coverage.skipped_records!>0);
    assert.equal(fs.existsSync(source),true);
  });

  it('retains a partial final record for a later append instead of acknowledging lost text',async()=>{
    const source=file('append',[header]);
    const line=JSON.stringify(record('appended','Recovered after append.'));
    fs.appendFileSync(source,line.slice(0,70));
    const first=await indexSessionFileStreamed(manager,source);
    assert.equal(first.complete,false);assert.equal(manager.getStats().messages,0);
    fs.appendFileSync(source,line.slice(70)+'\n');
    const second=await indexSessionFileStreamed(manager,source);
    assert.equal(second.complete,true);assert.equal(manager.getStats().messages,1);
    assert.equal(querySessionHistory(manager,{action:'list'}).messages[0].entry_id,'appended');
  });

  it('explicit directory import is bounded and resumes pending files',async()=>{
    file('one',[header,...Array.from({length:60},(_,i)=>record('m'+i,'value '.repeat(60)))]);
    const first=await indexAllSessionsStreamed(manager,root,{maxTotalBytes:8192,maxFileBytes:4096});
    assert.equal(first.reachedLimit,true);assert.ok(first.messagesIndexed>0);
    let result=first;
    for(let i=0;i<20&&result.reachedLimit;i++)result=await indexAllSessionsStreamed(manager,root,{maxTotalBytes:8192,maxFileBytes:4096});
    assert.equal(result.reachedLimit,undefined);
    assert.equal(manager.getStats().messages,60);
  });

  it('keeps a previously returned stable reference readable after a fork reindexes inherited IDs',()=>{
    indexSession(manager,{id:'original',project:'renderer',cwd:'/work/renderer',startedAt:header.timestamp,endedAt:null,messages:[{id:'inherited',role:'user',content:'Original decision.',timestamp:header.timestamp}]});
    const ref=querySessionHistory(manager,{action:'list'}).messages[0];
    indexSession(manager,{id:'fork',parentSessionId:'original',project:'renderer',cwd:'/work/renderer',startedAt:header.timestamp,endedAt:null,messages:[
      {id:'inherited',role:'user',content:'Original decision.',timestamp:header.timestamp},
      {id:'fork-only',role:'user',content:'Follow-up.',timestamp:'2026-12-02T10:00:00Z'},
    ]});
    const read=readSessionHistory(manager,{session_id:ref.session_id,entry_id:ref.entry_id,hydrate:false});
    assert.equal(read.message.content,'Original decision.');assert.equal(read.message.session_id,'original');
    assert.equal(querySessionHistory(manager,{action:'search',query:'Original decision',include_workers:true}).messages.length,1);
  });

  it('backfills unchanged old catalog sources and fork aliases through a bounded explicit pass',async()=>{
    fs.mkdirSync(path.join(root,'subagent-sessions'));
    const worker=file('subagent-sessions/old-worker',[{...header,id:'old-worker'},record('old-shared','Preserve this original answer.')]);
    const main=file('old-main',[{...header,id:'old-main'},record('old-shared','Preserve this original answer.')]);
    const original=new Map([worker,main].map(source=>[source,{bytes:fs.readFileSync(source),stat:fs.statSync(source)}]));
    fs.mkdirSync(path.join(dir,'memory'),{recursive:true});
    const old=new Database(path.join(dir,'memory','sessions.db'));
    old.exec(fs.readFileSync(new URL('../fixtures/history-legacy-schema.sql',import.meta.url),'utf8'));
    for(const [id,source] of [['old-worker',worker],['old-main',main]]){
      old.prepare('INSERT INTO sessions(id,project,cwd,started_at) VALUES(?,?,?,?)').run(id,'renderer','/work/renderer',header.timestamp);
      const stat=fs.statSync(source);
      old.prepare('INSERT INTO session_files(path,session_id,size,mtime_ms,indexed_at) VALUES(?,?,?,?,?)').run(source,id,stat.size,Math.trunc(stat.mtimeMs),header.timestamp);
    }
    old.prepare('INSERT INTO messages(id,session_id,role,content,timestamp) VALUES(?,?,?,?,?)').run('old-shared','old-worker','user','Preserve this original answer.',header.timestamp);
    old.close();
    const pending=indexChangedSessions(manager,root,{maxFilesToIndex:0});
    assert.equal(pending.sessionsDeferred,2);
    const imported=await indexAllSessionsStreamed(manager,root,{maxTotalBytes:8192,maxFileBytes:4096});
    assert.equal(imported.sessionsProcessed,2);assert.equal(imported.messagesIndexed,0);
    const page=querySessionHistory(manager,{action:'search',query:'original answer'});
    assert.equal(page.messages[0].session_id,'old-main');assert.equal(page.coverage.pending_files,0);
    assert.equal(readSessionHistory(manager,{session_id:'old-worker',entry_id:'old-shared',hydrate:false}).message.content,'Preserve this original answer.');
    const repeated=indexChangedSessions(manager,root);
    assert.equal(repeated.sessionsProcessed,0);assert.equal(repeated.sessionsSkipped,2);
    for(const [source,saved] of original){assert.deepEqual(fs.readFileSync(source),saved.bytes);assert.equal(fs.statSync(source).mtimeMs,saved.stat.mtimeMs);}
    assert.equal(manager.getStats().messages,1);
  });

});
