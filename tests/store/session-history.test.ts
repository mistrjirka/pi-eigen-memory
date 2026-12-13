import {describe,it,beforeEach,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import Database from 'better-sqlite3';
import {DatabaseManager} from '../../src/store/db.js';
import {indexSession,upsertSessionFileMetadata} from '../../src/store/session-indexer.js';
import {parseSessionFile,type ParsedSession} from '../../src/store/session-parser.js';
import {querySessionHistory,readSessionHistory,centeredHistorySnippet} from '../../src/store/session-history.js';
import {hydrateHistorySource} from '../../src/store/history-provenance.js';
import {searchSessions} from '../../src/store/session-search.js';

describe('backward-compatible conversation history',()=>{
  let dir:string,manager:DatabaseManager;
  beforeEach(()=>{dir=fs.mkdtempSync(path.join(os.tmpdir(),'history-compat-'));manager=new DatabaseManager(dir);manager.setQuickCheckOnOpen(false);});
  afterEach(()=>{manager.close();fs.rmSync(dir,{recursive:true,force:true});});
  function session(id='s',overrides:Partial<ParsedSession>={}):ParsedSession {
    return {id,project:'renderer',cwd:'/work/renderer',startedAt:'2026-12-01T10:00:00Z',endedAt:null,
      messages:[{id:id+'-u',role:'user',content:'Use all four comparison methods.',timestamp:'2026-12-01T10:01:00Z'}],...overrides};
  }
  function source(id:string,events:unknown[],folder='sessions'):string {
    const target=path.join(dir,folder,id+'.jsonl');fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,events.map(x=>JSON.stringify(x)).join('\n')+'\n');return target;
  }
  const header=(id:string)=>({type:'session',version:3,id,cwd:'/work/renderer',timestamp:'2026-12-01T10:00:00Z'});
  const message=(id:string,role:string,text:string,parentId:string|null=null)=>({type:'message',id,parentId,timestamp:'2026-12-01T10:01:00Z',message:{role,content:[{type:'text',text}]}});

  it('opens an actual old schema, preserves rows/FTS/memories, and immediately searches old chats',()=>{
    const raw=new Database(path.join(dir,'sessions.db'));
    raw.exec(fs.readFileSync(new URL('../fixtures/history-legacy-schema.sql',import.meta.url),'utf8'));
    raw.prepare('INSERT INTO sessions(id,project,cwd,started_at,message_count) VALUES(?,?,?,?,?)').run('old','renderer','/work/renderer','2026-12-01T10:00:00Z',2);
    raw.prepare('INSERT INTO messages(id,session_id,role,content,timestamp) VALUES(?,?,?,?,?)').run('old-u','old','user','Keep the Gaussian comparison.','2026-12-01T10:01:00Z');
    raw.prepare('INSERT INTO messages(id,session_id,role,content,timestamp) VALUES(?,?,?,?,?)').run('old-a','old','assistant','I will keep it.','2026-12-01T10:02:00Z');
    raw.prepare("INSERT INTO memories(project,target,content,created,last_referenced) VALUES(NULL,'user',?,?,?)").run('Durable existing preference','2026-11-01','2026-11-01');
    raw.close();
    const file=source('old',[header('old'),message('old-u','user','Keep the Gaussian comparison.'),message('old-a','assistant','I will keep it.','old-u')]);
    const original=fs.readFileSync(file),stat=fs.statSync(file);
    const db=manager.getDb();
    db.prepare('INSERT INTO session_files(path,session_id,size,mtime_ms,indexed_at) VALUES(?,?,?,?,?)').run(file,'old',stat.size,stat.mtimeMs,'2026-12-01T10:02:00Z');
    const page=querySessionHistory(manager,{action:'search',query:'Gaussian'});
    assert.deepEqual(page.messages.map(x=>x.entry_id),['old-u']);
    assert.equal(page.messages[0].author,'unknown');
    assert.equal(page.messages[0].source_type,'main');
    const read=readSessionHistory(manager,{session_id:'old',entry_id:'old-u'});
    assert.equal(read.message.content,'Keep the Gaussian comparison.');
    assert.equal(read.after[0].entry_id,'old-a');
    assert.equal(read.message.source_line,2);
    assert.deepEqual(manager.getStats(),{sessions:1,messages:2,memories:1});
    assert.equal((db.prepare("SELECT count(*) n FROM memory_fts WHERE memory_fts MATCH 'preference'").get() as any).n,1);
    assert.deepEqual(fs.readFileSync(file),original);
    assert.equal(fs.statSync(file).mtimeMs,stat.mtimeMs);
  });

  it('lists without keywords and paginates equal timestamps without losing old rows when new input arrives',()=>{
    indexSession(manager,session('page',{messages:Array.from({length:7},(_,i)=>({id:'m'+i,role:'user',content:'reply '+i,timestamp:'2026-12-01T10:01:00Z'}))}));
    const first=querySessionHistory(manager,{action:'list',limit:2});
    indexSession(manager,session('late',{messages:[{id:'later',role:'user',content:'new input',timestamp:'2026-12-02T10:01:00Z'}]}));
    const ids=first.messages.map(x=>x.entry_id);let cursor=first.next_cursor;
    while(cursor){const page=querySessionHistory(manager,{action:'list',limit:2,cursor});ids.push(...page.messages.map(x=>x.entry_id));cursor=page.next_cursor;}
    assert.deepEqual(ids,['m6','m5','m4','m3','m2','m1','m0']);
    assert.equal(new Set(ids).size,7);
    assert.throws(()=>querySessionHistory(manager,{action:'list',role:'all',cursor:first.next_cursor!}),/changed filters/);
  });

  it('uses date, role, session and project filters, including end-of-day date bounds',()=>{
    indexSession(manager,session('a'));
    indexSession(manager,session('b',{project:'unrelated',messages:[{id:'b-a',role:'assistant',content:'comparison',timestamp:'2026-12-03T22:00:00Z'}]}));
    assert.deepEqual(querySessionHistory(manager,{action:'list',from:'2026-12-01',to:'2026-12-01',project:'renderer',session_id:'a'}).messages.map(x=>x.entry_id),['a-u']);
    assert.deepEqual(querySessionHistory(manager,{action:'list',role:'assistant'}).messages.map(x=>x.entry_id),['b-a']);
    assert.throws(()=>querySessionHistory(manager,{from:'2026-02-31'}),/calendar/);
    assert.throws(()=>querySessionHistory(manager,{from:'2026-12-03',to:'2026-12-01'}),/before/);
  });

  it('orders and paginates old ISO timestamps by their actual instant across timezone offsets',()=>{
    indexSession(manager,session('offsets',{messages:[
      {id:'eight-utc',role:'user',content:'same subject',timestamp:'2026-12-01T10:00:00+02:00'},
      {id:'nine-utc',role:'user',content:'same subject',timestamp:'2026-12-01T09:00:00Z'},
    ]}));
    const first=querySessionHistory(manager,{action:'list',limit:1});
    assert.equal(first.messages[0].entry_id,'nine-utc');
    const second=querySessionHistory(manager,{action:'list',limit:1,cursor:first.next_cursor!});
    assert.equal(second.messages[0].entry_id,'eight-utc');
    assert.equal(searchSessions(manager,'same subject')[0].messageId,'nine-utc');
  });

  it('excludes worker-origin user messages from old catalogs without calling main unknown authors human',()=>{
    indexSession(manager,session('main',{sourcePath:'/home/u/.pi/agent/sessions/project/main.jsonl'}));
    indexSession(manager,session('worker',{sourcePath:'/home/u/.pi/agent/subagent-sessions/worker.jsonl'}));
    const plain=querySessionHistory(manager,{action:'search',query:'comparison'});
    assert.deepEqual(plain.messages.map(x=>x.session_id),['main']);
    assert.equal(plain.messages[0].author,'unknown');
    const all=querySessionHistory(manager,{action:'search',query:'comparison',include_workers:true});
    assert.equal(all.messages.find(x=>x.session_id==='worker')?.author,'agent');
    assert.equal(searchSessions(manager,'comparison').length,1);
    assert.equal(searchSessions(manager,'comparison',{includeWorkers:true}).length,2);
  });

  it('retains explicit worker provenance when file metadata is refreshed under a main-chat directory',()=>{
    const file=source('embedded-worker',[{...header('embedded-worker'),parentSessionId:'parent'},message('worker-task','user','Delegated comparison task.')]);
    indexSession(manager,parseSessionFile(file)!);upsertSessionFileMetadata(manager,file,'embedded-worker');
    assert.equal(querySessionHistory(manager,{action:'list'}).messages.length,0);
    const page=querySessionHistory(manager,{action:'list',include_workers:true});
    assert.equal(page.messages[0].source_type,'worker');
    assert.equal(page.messages[0].author,'agent');
  });

  it('ranks an older exact decision above a newer incidental mention and centers a late match',()=>{
    indexSession(manager,session('focused',{messages:[{id:'gold',role:'user',content:'Use Gaussian bins for this renderer.',timestamp:'2026-12-01T10:01:00Z'}]}));
    indexSession(manager,session('noisy',{messages:[{id:'noise',role:'user',content:'Gaussian '.repeat(400)+'unrelated material '.repeat(300)+'bins',timestamp:'2026-12-02T10:01:00Z'}]}));
    const page=querySessionHistory(manager,{action:'search',query:'Gaussian bins',limit:10,snippet_chars:200});
    assert.equal(page.messages[0].entry_id,'gold');
    indexSession(manager,session('late-match',{messages:[{id:'tail',role:'user',content:'intro '.repeat(10000)+'DEC v22 servo dimensions are 41 mm.',timestamp:'2026-12-03T10:01:00Z'}]}));
    const late=querySessionHistory(manager,{action:'search',query:'DEC v22 servo',snippet_chars:200});
    assert.match(late.messages[0].content,/DEC v22 servo/);
    assert.ok(late.messages[0].offset>4000);
    assert.equal(centeredHistorySnippet('a'.repeat(5000)+'servo exact', 'servo',100).text.includes('servo'),true);
  });

  it('keeps strict operator queries strict',()=>{
    indexSession(manager,session());
    assert.equal(querySessionHistory(manager,{action:'search',query:'comparison AND nonexistent'}).messages.length,0);
  });

  it('reads exact text in pages beyond the former 4000-character tool limit',()=>{
    const original='start '+Array.from({length:1500},(_,i)=>String(i)).join(' ')+' final detail';
    indexSession(manager,session('long',{messages:[{id:'long-text',role:'user',content:original,timestamp:'2026-12-01T10:01:00Z'}]}));
    let offset=0,result='';
    for(;;){const page=readSessionHistory(manager,{session_id:'long',entry_id:'long-text',before:0,after:0,offset,max_chars:1000,hydrate:false});result+=page.message.content;if(page.next_offset===null)break;offset=page.next_offset;}
    assert.equal(result,original);
  });

  it('uses parent ancestry across compaction/tool entries and does not splice sibling branches together',()=>{
    const file=source('tree',[
      header('tree'),message('question','assistant','Two or all four methods?'),
      {type:'compaction',id:'compact',parentId:'question',timestamp:'2026-12-01T10:01:00Z',summary:'Task continues',firstKeptEntryId:'question'},
      message('answer','user','All four.','compact'),
      message('branch-a','assistant','Branch A response.','answer'),
      message('branch-b','assistant','Branch B response.','answer'),
    ]);
    const parsed=parseSessionFile(file)!;indexSession(manager,parsed);upsertSessionFileMetadata(manager,file,'tree');
    const read=readSessionHistory(manager,{session_id:'tree',entry_id:'answer',before:2,after:2});
    assert.equal(read.context_kind,'branch');
    assert.equal(read.before[0].entry_id,'question');
    assert.equal(read.after.length,0);
    assert.equal(read.branch_ambiguous,true);
  });

  it('honestly uses chronological context when old ancestry is unavailable',()=>{
    indexSession(manager,session('unknown',{messages:[
      {id:'q',role:'assistant',content:'Two or all four?',timestamp:'2026-12-01T10:00:59Z'},
      {id:'a',role:'user',content:'All four.',timestamp:'2026-12-01T10:01:00Z'},
    ]}));
    const read=readSessionHistory(manager,{session_id:'unknown',entry_id:'a',hydrate:false});
    assert.equal(read.context_kind,'chronological');
    assert.equal(read.message.author,'unknown');
    assert.equal(read.before[0].content,'Two or all four?');
  });

  it('bounds hydration for a multi-gigabyte legacy trace and never rewrites it',()=>{
    const file=source('large',[header('large'),message('large-u','user','Old answer remains available.')]);
    const prefix=fs.readFileSync(file),fd=fs.openSync(file,'r+');fs.ftruncateSync(fd,3_700_000_000);fs.closeSync(fd);
    indexSession(manager,session('large',{sourcePath:file,messages:[{id:'large-u',role:'user',content:'Old answer remains available.',timestamp:'2026-12-01T10:01:00Z'}]}));
    const before=fs.statSync(file);
    const result=readSessionHistory(manager,{session_id:'large',entry_id:'large-u'});
    assert.equal(result.message.content,'Old answer remains available.');
    assert.ok(result.source_backfill!.bytes_read<=1024*1024);
    assert.equal(result.source_backfill!.complete,false);
    const pass=hydrateHistorySource(manager,'large',65536);
    assert.ok(pass.bytes_read<=65536);
    assert.equal(fs.statSync(file).size,before.size);
    assert.equal(fs.statSync(file).mtimeMs,before.mtimeMs);
    const check=Buffer.alloc(prefix.length),readFd=fs.openSync(file,'r');fs.readSync(readFd,check,0,check.length,0);fs.closeSync(readFd);
    assert.deepEqual(check,prefix);
  });

  it('resolves repository worktree aliases without changing original project rows',()=>{
    const repo=path.join(dir,'canonical'),worktree=path.join(dir,'experiment');
    fs.mkdirSync(repo);execFileSync('git',['init','-q',repo]);
    execFileSync('git',['-C',repo,'-c','user.name=History Test','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','initial']);
    execFileSync('git',['-C',repo,'worktree','add','-qb','experiment',worktree]);
    indexSession(manager,session('wt',{project:'experiment',cwd:worktree}));
    const page=querySessionHistory(manager,{action:'list',project:'canonical'});
    assert.equal(page.messages[0].session_id,'wt');
    assert.equal(page.messages[0].project,'canonical');
    assert.equal(querySessionHistory(manager,{action:'list',project:'experiment'}).messages.length,1);
    assert.equal((manager.getDb().prepare('SELECT project FROM sessions WHERE id=?').get('wt') as any).project,'experiment');
  });

  it('preserves explicit new input provenance while RPC and old inputs remain unknown',()=>{
    const text='Use four methods.';
    const fingerprint=createHash('sha256').update(text).digest('hex');
    const file=source('origin',[
      header('origin'),
      {type:'custom',id:'origin-note',parentId:null,customType:'history-input-origin',data:{version:1,fingerprint,author:'human',transport:'interactive'}},
      message('human','user',text,'origin-note'),
      message('agent','user','Delegated task.','human'),
    ]);
    const parsed=parseSessionFile(file)!;
    parsed.historyEntries!.find(x=>x.id==='agent')!.author='agent';
    indexSession(manager,parsed);
    const page=querySessionHistory(manager,{action:'list'});
    assert.deepEqual(page.messages.map(x=>x.entry_id),['human']);
    assert.equal(page.messages[0].author,'human');
  });

  it('keeps cursor paging correct when the total output budget shortens a requested page',()=>{
    indexSession(manager,session('budget',{messages:Array.from({length:8},(_,i)=>({id:'budget-'+i,role:'user',content:'x'.repeat(800),timestamp:'2026-12-01T10:01:00Z'}))}));
    const ids:string[]=[];let cursor:string|null|undefined;
    do{
      const result=querySessionHistory(manager,{action:'list',limit:8,snippet_chars:800,max_chars:2000,cursor:cursor??undefined});
      assert.ok(JSON.stringify(result).length<=2000);
      ids.push(...result.messages.map(x=>x.entry_id));cursor=result.next_cursor;
    }while(cursor);
    assert.equal(ids.length,8);assert.equal(new Set(ids).size,8);
  });

  it('reconstructs Czech and emoji source text over code-point read pages without splitting context',()=>{
    const text='🙂'+('Příliš žluťoučký kůň 🧠🧪 řekl: ano!\t'.repeat(170))+'🌍 konec';
    const context='🧠🙂'.repeat(400);
    const file=source('unicode',[header('unicode'),message('before','assistant',context),message('unicode-u','user',text,'before'),message('after','assistant',context,'unicode-u')]);
    const original=fs.readFileSync(file);
    indexSession(manager,parseSessionFile(file)!);
    let offset=0,result='',pages=0;
    for(;;){
      const page=readSessionHistory(manager,{session_id:'unicode',entry_id:'unicode-u',before:1,after:1,offset,max_chars:401,hydrate:false});
      assert.equal(page.message.content_chars,Array.from(text).length);
      assert.equal(page.message.offset,offset);
      for(const row of [page.message,...page.before,...page.after])assert.equal(Buffer.from(row.content,'utf8').toString('utf8'),row.content);
      result+=page.message.content;pages++;assert.ok(pages<100);
      if(page.next_offset===null)break;
      assert.equal(page.next_offset,offset+Array.from(page.message.content).length);offset=page.next_offset;
    }
    assert.ok(pages>5);assert.equal(result,text);assert.deepEqual(fs.readFileSync(file),original);
  });

  it('budgets complete serialized pages with long metadata, escaped Unicode text, pending coverage, and cursors',()=>{
    indexSession(manager,session('metadata-'+('s'.repeat(80)),{
      cwd:'/work/'+('directory'.repeat(25)),sourcePath:'/home/u/.pi/agent/sessions/'+('source-'.repeat(95))+'.jsonl',
      messages:Array.from({length:5},(_,i)=>({id:'metadata-'+i,role:'user',content:'\t"\\🙂'.repeat(300),timestamp:'2026-12-01T10:01:00Z'})),
    }));
    manager.getDb().prepare('INSERT INTO history_index_pending(path,reason,indexed_bytes,total_bytes,skipped_records) VALUES(?,?,?,?,?)').run('/pending','budget',17,3_700_000_000,123);
    const ids:string[]=[];let cursor:string|null|undefined;
    do{
      const page=querySessionHistory(manager,{action:'list',limit:5,snippet_chars:1000,max_chars:2300,cursor:cursor??undefined});
      assert.ok(JSON.stringify(page).length<=2300);
      assert.equal(page.coverage.pending_bytes,3_699_999_983);
      assert.equal(page.coverage.skipped_records,123);
      for(const row of page.messages){assert.equal(Buffer.from(row.content,'utf8').toString('utf8'),row.content);ids.push(row.entry_id);}
      cursor=page.next_cursor;
    }while(cursor);
    assert.equal(ids.length,5);assert.equal(new Set(ids).size,5);
  });

  it('keeps main answers discoverable when a worker copy was indexed first and accepts both stable source references',()=>{
    const inherited=message('shared-u','user','Keep the Gaussian comparison.');
    const worker=source('first-worker',[header('first-worker'),inherited,message('delegated','user','Run the delegated task.','shared-u')],'subagent-sessions');
    const main=source('later-main',[header('later-main'),inherited,message('main-reply','assistant','I will keep it.','shared-u')]);
    const workerBytes=fs.readFileSync(worker),mainBytes=fs.readFileSync(main);
    indexSession(manager,parseSessionFile(worker)!);
    const oldRef=querySessionHistory(manager,{action:'search',query:'Gaussian',include_workers:true}).messages[0];
    assert.equal(oldRef.session_id,'first-worker');
    indexSession(manager,parseSessionFile(main)!);
    const page=querySessionHistory(manager,{action:'search',query:'Gaussian'});
    assert.equal(page.messages.length,1);assert.equal(page.messages[0].session_id,'later-main');
    assert.equal(page.messages[0].source_type,'main');assert.equal(page.messages[0].author,'unknown');
    assert.equal(searchSessions(manager,'Gaussian')[0].sessionId,'later-main');
    assert.equal(querySessionHistory(manager,{action:'list',session_id:'later-main'}).messages[0].entry_id,'shared-u');
    const mainRead=readSessionHistory(manager,{session_id:'later-main',entry_id:'shared-u',hydrate:false});
    assert.equal(mainRead.after[0].entry_id,'main-reply');assert.equal(mainRead.context_kind,'branch');
    assert.equal(readSessionHistory(manager,{session_id:oldRef.session_id,entry_id:oldRef.entry_id,hydrate:false}).message.content,inherited.message.content[0].text);
    assert.equal((manager.getDb().prepare('SELECT session_id FROM messages WHERE id=?').get('shared-u') as any).session_id,'first-worker');
    assert.equal((manager.getDb().prepare('SELECT COUNT(*) AS n FROM messages WHERE id=?').get('shared-u') as any).n,1);
    assert.deepEqual(fs.readFileSync(worker),workerBytes);assert.deepEqual(fs.readFileSync(main),mainBytes);
  });

});
