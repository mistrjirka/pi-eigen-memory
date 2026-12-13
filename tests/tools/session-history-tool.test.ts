import {describe,it,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {DatabaseManager} from '../../src/store/db.js';
import {indexSession} from '../../src/store/session-indexer.js';
import {registerSessionHistoryTool} from '../../src/tools/session-history-tool.js';
import {registerSessionSearchTool} from '../../src/tools/session-search-tool.js';
import {setupHistoryInputProvenance} from '../../src/handlers/history-provenance.js';

describe('session_history tool',()=>{
  let dir='',manager:DatabaseManager|undefined;
  afterEach(()=>{manager?.close();manager=undefined;if(dir)fs.rmSync(dir,{recursive:true,force:true});dir='';});
  function tool(){
    dir=fs.mkdtempSync(path.join(os.tmpdir(),'history-tool-'));manager=new DatabaseManager(dir);manager.setQuickCheckOnOpen(false);
    indexSession(manager,{id:'s',project:'renderer',cwd:'/work/renderer',startedAt:'2026-12-01T10:00:00Z',endedAt:null,
      messages:Array.from({length:10},(_,i)=>({id:'m'+i,role:i%2?'assistant':'user',timestamp:'2026-12-01T10:01:00Z',content:'prefix '.repeat(800)+' matching needle '+i}))});
    let captured:any;registerSessionHistoryTool({registerTool:(value:any)=>{captured=value;}} as any,manager);return captured;
  }
  it('lists earlier user-role messages without query and emits a continuation cursor within the output budget',async()=>{
    const registered=tool();
    assert.equal(registered.name,'session_history');
    const result=await registered.execute('call',{action:'list',limit:50,snippet_chars:2000,max_chars:3000});
    assert.equal(result.isError,undefined);
    assert.ok(result.content[0].text.length<=3000);
    const page=JSON.parse(result.content[0].text);
    assert.ok(page.next_cursor);
    assert.ok(page.messages.every((x:any)=>x.role==='user'&&x.author==='unknown'));
    assert.equal(result.details.count,page.messages.length);
  });
  it('returns exact read text with next_offset and clear chronological-context status for old rows',async()=>{
    const registered=tool();
    const result=await registered.execute('call',{action:'read',session_id:'s',entry_id:'m4',before:1,after:1,max_chars:4000});
    assert.equal(result.isError,undefined);
    assert.ok(result.content[0].text.length<=4000);
    const value=JSON.parse(result.content[0].text);
    assert.equal(value.message.entry_id,'m4');
    assert.equal(value.context_kind,'chronological');
    assert.ok(value.next_offset>0);
  });
  it('rejects invalid read and search requests with an actionable error',async()=>{
    const registered=tool();
    assert.match((await registered.execute('call',{action:'read'})).content[0].text,/session_id and entry_id/);
    const missing=await registered.execute('call',{action:'search'});
    assert.equal(missing.isError,true);
    assert.match(missing.content[0].text,/action=list/);
  });
  it('preserves the legacy schema and returns match-centered excerpts plus stable references',async()=>{
    tool();
    let captured:any;registerSessionSearchTool({registerTool:(value:any)=>{captured=value;}} as any,manager!);
    const result=await captured.execute('legacy',{query:'matching needle',role:'user',snippetChars:200});
    assert.match(result.content[0].text,/matching needle/);
    assert.match(result.content[0].text,/session_id=s entry_id=m/);
    assert.match(result.content[0].text,/author=unknown/);
    assert.equal(result.details.snippetChars,200);
  });
  it('records new transport provenance without claiming RPC is necessarily a human',()=>{
    let handler:any;const entries:any[]=[];
    setupHistoryInputProvenance({on:(_event:any,callback:any)=>{handler=callback;},appendEntry:(kind:any,data:any)=>entries.push({kind,data})} as any);
    handler({text:'yes',source:'interactive'});
    handler({text:'yes',source:'rpc'});
    handler({text:'delegated work',source:'extension'});
    assert.deepEqual(entries.map(x=>x.data.author),['human','unknown','agent']);
    assert.ok(entries.every(x=>x.kind==='history-input-origin'&&x.data.fingerprint.length===64));
    assert.ok(entries.every(x=>!('text' in x.data)));
  });
  it('reconstructs Unicode through exact-read tool pages within the actual serialized budget',async()=>{
    const registered=tool();
    const text='🧠'+('Příliš žluťoučký 🙂\t"\\'.repeat(150))+' konec 🌍';
    indexSession(manager!,{id:'unicode',project:'renderer',cwd:'/work/renderer',startedAt:'2026-12-01T10:00:00Z',endedAt:null,messages:[{id:'unicode-u',role:'user',content:text,timestamp:'2026-12-01T10:01:00Z'}]});
    let offset=0,assembled='',pages=0;
    for(;;){
      const result=await registered.execute('call',{action:'read',session_id:'unicode',entry_id:'unicode-u',offset,before:0,after:0,max_chars:2000});
      assert.equal(result.isError,undefined);assert.ok(result.content[0].text.length<=2000);
      const page=JSON.parse(result.content[0].text);assembled+=page.message.content;assert.ok(++pages<100);
      assert.equal(result.details.next_offset,page.next_offset);
      assert.equal(Buffer.from(page.message.content,'utf8').toString('utf8'),page.message.content);
      if(page.next_offset===null)break;offset=page.next_offset;
    }
    assert.equal(assembled,text);assert.ok(pages>2);
  });

});
