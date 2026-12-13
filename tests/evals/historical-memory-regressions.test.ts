import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseManager } from '../../src/store/db.js';
import { addMemory, searchMemories, searchEigenMemoriesBounded } from '../../src/store/sqlite-memory-store.js';
import { registerMemorySearchTool } from '../../src/tools/memory-search-tool.js';
import { MemoryStore } from '../../src/store/memory-store.js';
import { memoryFingerprint, type MemoryEvidence } from '../../src/memory-evidence.js';
import { rankEigenHints } from '../../src/recall-query.js';
import { upgradeLegacyMemoryPolicy } from '../../src/prompt-context.js';
import { buildEigenLearningPrompt, eigenSignalForUser, setupEigenLearning } from '../../src/handlers/eigen-learning.js';
import type { MemoryConfig } from '../../src/types.js';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'eigen-history-regression-'));
  const db = new DatabaseManager(join(dir, 'index'));
  return { dir, db, close: () => { db.close(); rmSync(dir, {recursive:true, force:true}); } };
}
function note(db: DatabaseManager, content: string, project: string | null, evidence?: MemoryEvidence) {
  const entry = addMemory(db, content, 'memory', project ?? undefined);
  if (evidence) db.getDb().prepare('UPDATE memories SET evidence_json=? WHERE id=?').run(JSON.stringify(evidence), entry.id);
  return entry;
}
function registered(db: DatabaseManager) {
  const tools: Record<string, any> = {};
  registerMemorySearchTool({registerTool:(tool:any)=>{tools[tool.name]=tool;}} as any, db, {projectName:'demo'});
  return tools;
}

test('manual search hides explicitly replaced legacy notes even when the replacement uses other words', async () => {
  const f=fixture();
  try {
    const old='Calendar uses a restricted two-tool catalog.';
    const original=note(f.db,old,'demo');
    const revision=note(f.db,'Provide all four scheduling operations.','demo',{origin:'observation',scope:'project',supersedes:[memoryFingerprint(old)]});
    assert.deepEqual(searchMemories(f.db,'two-tool',{project:'demo'}),[]);
    const historical=searchMemories(f.db,'two-tool',{project:'demo',includeSuperseded:true});
    assert.equal(historical[0].id,original.id);
    assert.deepEqual(historical[0].supersededBy,[revision.id]);
    const tools=registered(f.db);
    const shown=await tools.memory_search.execute('x',{query:'two-tool',include_superseded:true});
    assert.match(shown.content[0].text,/Superseded by:/);
    const read=await tools.memory_read.execute('x',{id:original.id});
    assert.deepEqual(read.details.superseded_by,[revision.id]);
    assert.match(read.content[0].text,/restricted two-tool/);
  } finally {f.close();}
});

test('revision links respect project, branch, task, and historical time boundaries', () => {
  const f=fixture();
  try {
    const old='Renderer uses eight fixed lanes.';
    const a=note(f.db,old,'demo'); const b=note(f.db,old,'other');
    note(f.db,'Renderer uses four lanes.','demo',{origin:'observation',scope:'branch',branch:'experiment',observedAt:'2026-12-10T12:00:00Z',supersedes:[memoryFingerprint(old)]});
    assert.equal(searchMemories(f.db,'eight',{project:'demo'})[0].id,a.id);
    assert.equal(searchMemories(f.db,'eight',{project:'demo',branch:'main'})[0].id,a.id);
    assert.deepEqual(searchMemories(f.db,'eight',{project:'demo',branch:'experiment'}),[]);
    assert.equal(searchMemories(f.db,'eight',{project:'other',branch:'experiment'})[0].id,b.id);
    assert.equal(searchMemories(f.db,'eight',{project:'demo',branch:'experiment',asOf:'2026-12-09T12:00:00Z'})[0].id,a.id);
    note(f.db,'Renderer uses six lanes for this task.','demo',{origin:'observation',scope:'task',sessionId:'task-a',supersedes:[memoryFingerprint(old)]});
    assert.equal(searchMemories(f.db,'eight',{project:'demo',sessionId:'task-b'})[0].id,a.id);
    assert.deepEqual(searchMemories(f.db,'eight',{project:'demo',sessionId:'task-a'}),[]);
  } finally {f.close();}
});

test('automatic and manual revision handling do not hide identical notes in another project', () => {
  const old='Renderer uses eight fixed lanes.';
  const hints=[
    {content:old,project:'demo',created:'2026-12-01',category:null},
    {content:old,project:'other',created:'2026-12-01',category:null},
    {content:'Renderer uses four lanes.',project:'demo',created:'2026-12-10',category:null,evidence:{origin:'observation' as const,scope:'project' as const,supersedes:[memoryFingerprint(old)]}},
  ];
  const ranked=rankEigenHints(hints,'renderer fixed lanes');
  assert.equal(ranked.find(x=>x.hint.project==='demo'&&x.hint.content===old)?.excluded,'superseded');
  assert.equal(ranked.find(x=>x.hint.project==='other')?.excluded,undefined);
});

test('limit counts active entries rather than obsolete matches and leaves old metadata optional', () => {
  const f=fixture();
  try {
    const keys:string[]=[];
    for(let i=0;i<8;i++){const text='Calendar legacy rule '+i;note(f.db,text,'demo');keys.push(memoryFingerprint(text));}
    note(f.db,'Updated scheduling specification.','demo',{origin:'observation',scope:'project',supersedes:keys});
    const active=note(f.db,'Calendar active rule.','demo');
    assert.deepEqual(searchMemories(f.db,'Calendar',{project:'demo',limit:1}).map(x=>x.id),[active.id]);
    f.db.getDb().prepare('UPDATE memories SET evidence_json=? WHERE id=?').run('legacy invalid metadata',active.id);
    assert.equal(searchMemories(f.db,'Calendar',{project:'demo',limit:1})[0].id,active.id);
  } finally {f.close();}
});

test('a late match is visible in the bounded snippet and exact read reconstructs the source', async () => {
  const f=fixture();
  try {
    const content='Background detail. '.repeat(350)+'Use the violet calibration marker for the final measurement.';
    const entry=note(f.db,content,'demo',{origin:'observation',sessionId:'source-session',entryId:'source-entry'});
    const tools=registered(f.db);
    const search=await tools.memory_search.execute('x',{query:'violet calibration',snippet_chars:200,max_chars:800});
    assert.ok(search.content[0].text.length<=800);
    assert.match(search.content[0].text,/violet calibration/);
    assert.match(search.content[0].text,/source-session\/source-entry/);
    let offset=0, reconstructed='';
    for(let i=0;i<100;i++){
      const page=await tools.memory_read.execute('x',{id:entry.id,offset,max_chars:1000});
      reconstructed+=page.content[0].text.split('\n').slice(2).join('\n').replace(/\n\[next_offset=\d+\]$/,'');
      if(page.details.next_offset===null)break;
      offset=page.details.next_offset;
    }
    assert.equal(reconstructed,content);
  } finally {f.close();}
});

test('an exact whole-entry update succeeds atomically while partial selectors protect sibling facts', async () => {
  const f=fixture();
  try {
    const cfg={memoryDir:join(f.dir,'notes'),memoryMode:'policy-only',memoryCharLimit:10000,userCharLimit:10000,autoConsolidate:false} as MemoryConfig;
    const store=new MemoryStore(cfg);await store.loadFromDisk();
    const original='The service uses version two. Its port is 18011. All models are resident.';
    const replacement='The service uses version three. Its port is 18012. All models preload.';
    assert.equal((await store.add('memory',original)).success,true);
    assert.equal((await store.replace('memory','version two','The service uses version three.')).success,false);
    assert.equal((await store.replace('memory',original,replacement)).success,true);
    const disk=readFileSync(join(f.dir,'notes','MEMORY.md'),'utf8');
    assert.match(disk,/version three/);assert.doesNotMatch(disk,/version two/);
    const reloaded=new MemoryStore(cfg);await reloaded.loadFromDisk();
    assert.deepEqual(reloaded.getMemoryEntries(),[replacement]);
  } finally {f.close();}
});

test('legacy custom guidance upgrades idempotently without rewriting unrelated user instructions', () => {
  const old='Keep my custom terminology.\n- For user preferences, search target="user" with concrete terms from the request.\n- For project conventions or repo decisions, search with the current project filter and concrete terms from the request; when the project name is unknown, search target="project" to match project-attributed memories regardless of name.\n- session_search: search indexed past conversation messages.';
  const next=upgradeLegacyMemoryPolicy(old);
  assert.match(next,/target="user", project=null/);assert.match(next,/scope="all"/);
  assert.match(next,/session_history/);assert.match(next,/Keep my custom terminology/);
  assert.equal(upgradeLegacyMemoryPolicy(next),next);
  assert.equal(upgradeLegacyMemoryPolicy('My entirely custom policy.'),'My entirely custom policy.');
});

test('Czech decisions and common remember misspellings are captured without saving a generic question', () => {
  assert.equal(eigenSignalForUser('Zatím budeme pracovat na lokálním JSON souboru.')?.kind,'decision');
  assert.equal(eigenSignalForUser('Už jsem říkal, že chci všechny čtyři nástroje.')?.kind,'correction');
  assert.equal(eigenSignalForUser('Remeber that the demo stays local.')?.kind,'decision');
  assert.equal(eigenSignalForUser('Jak funguje JSON?'),null);
  assert.equal(eigenSignalForUser('Can you explain a calendar?'),null);
});

test('learning retains the original answer and its question after a long tool-heavy turn', () => {
  const entries:any[]=[
    {type:'message',id:'question',message:{role:'assistant',content:'Should the calendar expose two or four tools?'}},
    {type:'message',id:'answer',message:{role:'user',content:'All four, keep the full catalog.'}},
    ...Array.from({length:25},(_,i)=>({type:'message',id:'progress-'+i,message:{role:'assistant',content:'Measured progress '+i}})),
  ];
  const prompt=buildEigenLearningPrompt(entries,[{kind:'decision',detail:'Keep the full catalog.',source:{sessionId:'old-session',entryId:'answer'}}],[],3500);
  assert.match(prompt,/two or four tools/);assert.match(prompt,/All four/);assert.match(prompt,/entry=answer/);
  assert.ok(prompt.length<=3500);
});

test('a new user decision displaces error noise and the learned note keeps its source entry', async () => {
  const f=fixture();const handlers:Record<string,Function[]>={};let captured:any;
  let done!:()=>void;const settled=new Promise<void>(resolve=>{done=resolve;});
  const config={reviewEnabled:true,eigenLearningEnabled:true,eigenLearningCooldownMs:0,eigenLearningMaxChars:1500} as MemoryConfig;
  const ctx={cwd:f.dir,sessionManager:{getSessionId:()=> 'old-session',getLeafId:()=> 'user-answer',getBranch:()=>[{type:'message',id:'question',message:{role:'assistant',content:'Should Calendar expose two or four tools?'}},{type:'message',id:'user-answer',message:{role:'user',content:'From now on use all four calendar tools.'}}]}} as any;
  try {
    setupEigenLearning({on:(key:string,fn:Function)=>{(handlers[key]??=[]).push(fn);}} as any,{} as any,{} as any,config,f.db,'demo',{
      env:{},runReview:async(_ctx,_store,_project,options)=>{captured=options;return {ok:true,appliedCount:0};},writeReport:()=>{},onSettled:done,
    });
    for(let i=0;i<5;i++)handlers.tool_result[0]({toolName:'bash',isError:true,content:[{type:'text',text:('Failed command '+i+' '+ 'Diagnostic detail. '.repeat(60)).slice(0,750)}]},ctx);
    handlers.message_end[0]({message:{role:'user',content:'From now on use all four calendar tools.'}},ctx);
    handlers.agent_end[0]({},ctx);await settled;
    assert.match(captured.userPrompt,/all four calendar tools/);
    assert.match(captured.userPrompt,/two or four tools/);
    assert.equal(captured.userPrompt.match(/From now on use all four calendar tools/g)?.length,1);
    assert.ok(captured.userPrompt.indexOf('all four calendar tools') < captured.userPrompt.indexOf('[error]'));
    assert.ok(captured.userPrompt.length<=1500);
    assert.equal(captured.evidence.entryId,'user-answer');assert.equal(captured.evidence.sessionId,'old-session');
    assert.match(captured.evidence.evidence,/all four calendar tools/);
  } finally {f.close();}
});


test('automatic recall excludes a long obsolete note even if its replacement is outside the query sample', () => {
  const f=fixture();
  try {
    const old='Calendar restricted catalog. '+ 'Earlier detailed description. '.repeat(200);
    note(f.db,old,'demo');
    note(f.db,'Provide all four scheduling operations.','demo',{origin:'observation',scope:'project',supersedes:[memoryFingerprint(old)]});
    const candidates=searchEigenMemoriesBounded(f.db,'restricted catalog',{project:'demo',maxCandidates:16,recentProjectCandidates:0});
    assert.equal(candidates.length,1);
    assert.equal(rankEigenHints(candidates,'restricted catalog')[0].excluded,'superseded');
  } finally {f.close();}
});


test('learning supersedes a long stored note with its complete fingerprint and keeps only an excerpt in the prompt', async () => {
  const f=fixture();const handlers:Record<string,Function[]>={};let captured:any;
  let done!:()=>void;const settled=new Promise<void>(resolve=>{done=resolve;});
  const original='Calendar catalog uses two tools. '+'Earlier detailed description. '.repeat(120)+'FULL_NOTE_END_MARKER';
  const old=note(f.db,original,'demo');
  const decision='From now on the Calendar catalog has four tools.';
  const ctx={cwd:f.dir,sessionManager:{getSessionId:()=> 'old-session',getLeafId:()=> 'user-answer',getBranch:()=>[{type:'message',id:'user-answer',message:{role:'user',content:decision}}]}} as any;
  try {
    setupEigenLearning({on:(key:string,fn:Function)=>{(handlers[key]??=[]).push(fn);}} as any,{} as any,{} as any,{reviewEnabled:true,eigenLearningEnabled:true,eigenLearningCooldownMs:0} as MemoryConfig,f.db,'demo',{
      env:{},runReview:async(_ctx,_store,_project,options)=>{captured=options;return {ok:true,appliedCount:0};},writeReport:()=>{},onSettled:done,
    });
    handlers.message_end[0]({message:{role:'user',content:decision}},ctx);
    handlers.agent_end[0]({},ctx);await settled;
    assert.deepEqual(captured.operationLimits.allowedSupersedes,[memoryFingerprint(original)]);
    assert.ok(captured.userPrompt.includes('[key='+memoryFingerprint(original)+']'));
    assert.doesNotMatch(captured.userPrompt,/FULL_NOTE_END_MARKER/);
    note(f.db,'Calendar catalog has four scheduling operations.','demo',{origin:'observation',scope:'project',supersedes:captured.operationLimits.allowedSupersedes});
    assert.ok(!searchMemories(f.db,'two tools',{project:'demo'}).some(entry=>entry.id===old.id));
  } finally {f.close();}
});

test('manual history labels branch and task applicability while automatic recall excludes other contexts', async () => {
  const f=fixture();
  try {
    const branch=note(f.db,'Renderer experiment uses four fixed lanes.','demo',{origin:'observation',scope:'branch',branch:'experiment'});
    const task=note(f.db,'Renderer task uses six fixed lanes.','demo',{origin:'observation',scope:'task',sessionId:'task-a'});
    const historical=searchMemories(f.db,'renderer fixed lanes',{project:'demo',branch:'main',sessionId:'task-b'});
    assert.deepEqual(new Set(historical.map(entry=>entry.id)),new Set([branch.id,task.id]));
    const automatic=rankEigenHints(searchEigenMemoriesBounded(f.db,'renderer fixed lanes',{project:'demo'}),'renderer fixed lanes',{branch:'main',sessionId:'task-b'});
    assert.equal(automatic.find(entry=>entry.hint.id===branch.id)?.excluded,'different branch');
    assert.equal(automatic.find(entry=>entry.hint.id===task.id)?.excluded,'different task');
    const tools=registered(f.db);
    const search=await tools.memory_search.execute('x',{query:'renderer fixed lanes'});
    assert.match(search.content[0].text,/Applicability: branch=experiment/);
    assert.match(search.content[0].text,/Applicability: task=task-a/);
    const readBranch=await tools.memory_read.execute('x',{id:branch.id});
    const readTask=await tools.memory_read.execute('x',{id:task.id});
    assert.match(readBranch.content[0].text,/Applicability: branch=experiment/);
    assert.match(readTask.content[0].text,/Applicability: task=task-a/);
    assert.equal(readBranch.details.evidence.scope,'branch');
    assert.equal(readTask.details.evidence.scope,'task');
  } finally {f.close();}
});
