import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '../src/settings.js';
import { Profiles } from '../src/profiles.js';
import { createClara } from '../src/application.js';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'clara-settings-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const config={dataRoot:root,piDefaultsDir:join(root,'defaults'),configPath:join(root,'config.json')};
  await mkdir(config.piDefaultsDir);
  await writeFile(join(config.piDefaultsDir,'settings.json'),JSON.stringify({presence:{contextMessages:5},unrelated:{keep:true}}));
  await writeFile(config.configPath,JSON.stringify({dataRoot:root,modules:{presence:{enabled:true}}}));
  const owner={id:'owner',admin:true},member={id:'member',admin:false};
  const profiles=new Profiles(config),settings=new Settings(config,profiles,{read:async()=>({users:{owner,member}})},()=>{});
  return {root,config,owner,member,profiles,settings};
}

test('settings enforce roles, reject stale saves and preserve unrelated configuration',async t=>{
  const {config,owner,member,settings}=await fixture(t);
  await assert.rejects(settings.save(member,{shared:{}}),{status:403});
  await assert.rejects(settings.advanced(member),{status:403});
  await assert.rejects(settings.tasks(member,'owner'),{status:403});
  await assert.rejects(settings.save(member,{personal:{defaultModel:'another'}}),{status:403});
  let state=await settings.view(owner);
  state.shared.presence.contextMessages=9;
  await settings.save(owner,{shared:state.shared,sharedHash:state.sharedHash});
  await assert.rejects(settings.save(owner,{shared:state.shared,sharedHash:state.sharedHash}),{status:409});
  const saved=JSON.parse(await readFile(join(config.piDefaultsDir,'settings.json'),'utf8'));
  assert.equal(saved.presence.contextMessages,9);assert.deepEqual(saved.unrelated,{keep:true});
  await settings.save(member,{personal:{defaultThinkingLevel:'low',imageWorkbench:{characterId:'synthetic'}}});
  state=await settings.view(member);assert.equal(state.shared,undefined);assert.equal(state.application,undefined);
  assert.equal(state.personal.defaultThinkingLevel,'low');assert.equal(state.personal.imageWorkbench.characterId,'synthetic');
  await writeFile(join(config.piDefaultsDir,'auth.json'),JSON.stringify({fixture:{type:'api_key',key:'synthetic'}}));
  assert((await settings.advanced(owner)).files.some(file=>file.id==='defaults:auth.json'));
  settings.context=async()=>({hub:{ready:async()=>({invoke:async()=>[]})}});
  const tools=await settings.tools(owner,'member');
  const first=await settings.servers(owner,'member',{hash:tools.hash,mcpServers:{demo:{url:'https://example.invalid/mcp'}}});
  const second=await settings.servers(owner,'member',{hash:first.hash,mcpServers:{demo:{url:'https://example.invalid/mcp',description:'Updated'}}});
  assert.notEqual(first.hash,second.hash);
});

test('connections use native Pi config, preserve settings and protect admin writes and the shared default',async t=>{
  const {config,owner,member,settings}=await fixture(t),path=join(config.piDefaultsDir,'models.json');
  await assert.rejects(settings.connections(member),{status:403});
  const first=await settings.connections(owner);
  const document={providers:{local:{api:'openai-completions',baseUrl:'http://127.0.0.1:8080/v1',apiKey:'synthetic',compat:{supportsStore:false},models:[{id:'chat',contextWindow:262144,maxTokens:131072,input:['text','image']}]}}};
  const saved=await settings.connections(owner,{document,hash:first.hash});
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),document);
  await assert.rejects(settings.connections(owner,{document,hash:first.hash}),{status:409});
  await assert.rejects(settings.connections(member,{document,hash:saved.hash}),{status:403});
  for(const models of [[{id:'chat'},{id:'chat'}],[{id:''}],[{id:'chat',contextWindow:0}]]){
    const invalid=structuredClone(document);invalid.providers.local.models=models;
    await assert.rejects(settings.connections(owner,{document:invalid,hash:saved.hash}),{status:400});
  }
  const sharedPath=join(config.piDefaultsDir,'settings.json');
  const shared={...await settings.shared(),defaultProvider:'local',defaultModel:'chat'};
  await writeFile(sharedPath,JSON.stringify(shared));
  await assert.rejects(settings.connections(owner,{document:{providers:{}},hash:saved.hash}),{status:400});
  const added=structuredClone(document);added.providers.remote={api:'openai-completions',baseUrl:'https://example.invalid/v1',apiKey:'synthetic-remote',models:[{id:'second',contextWindow:1048576}]};
  const next=await settings.connections(owner,{document:added,hash:saved.hash});
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),added);
  delete added.providers.remote;
  await settings.connections(owner,{document:added,hash:next.hash});
  assert.deepEqual(JSON.parse(await readFile(sharedPath,'utf8')),shared);
});

test('SOUL source round trips preserve headers and tasks are validated without executing their code',async t=>{
  const {root,owner,profiles,settings}=await fixture(t);
  await profiles.initialize(owner);
  const soul='Preamble\n---\nmodule: core\ndescription: "A description"\nalways_load: true\n# keep this comment\n---\nBody\n';
  const initial=await settings.soul(owner);
  const saved=await settings.soul(owner,{text:soul,hash:initial.hash});
  assert.equal(saved.document.preamble+saved.document.sections.map(s=>s.header+s.body).join(''),soul);
  assert.equal(await profiles.soul(owner),soul);
  await assert.rejects(settings.soul(owner,{text:'stale',hash:initial.hash}),{status:409});
  const source='/**\n * @every 6 months\n * @mode deterministic\n */\nthrow new Error("must not execute on save");\n';
  await settings.tasks(owner,'owner','example.ts',{source},'PUT');
  const tasks=await settings.tasks(owner,'owner',null,undefined,'GET');
  assert.deepEqual(tasks.items[0].every,{months:6});assert.equal(tasks.items[0].source,source);
  assert.equal(await readFile(join(root,'users/owner/tasks/example.ts'),'utf8'),source);
  await assert.rejects(settings.tasks(owner,'owner','../escape.js',{source},'PUT'),{status:400});
  await settings.tasks(owner,'owner','example.ts',undefined,'DELETE');
  assert.deepEqual((await settings.tasks(owner,'owner',null,undefined,'GET')).items,[]);
});

test('settings reload waits for accepted chat work before applying changes',async t=>{
  const {config,owner}=await fixture(t);let reloaded=0;
  const app=await createClara({...config,tasks:{enabled:false},onReload:async()=>{reloaded++;}});
  const chat={state:{busy:true},submissions:new Map()},hub={workers:new Set([chat]),close:async()=>{}};
  app.contexts.set('controlled',{hub});t.after(()=>app.close());
  await app.settings.save(owner,{personal:{defaultThinkingLevel:'low'}});
  await delay(600);assert.equal(reloaded,0);
  chat.state.busy=false;
  for(let i=0;i<100&&!reloaded;i++)await delay(10);
  assert.equal(reloaded,1);assert.equal(chat.closing,true);
});

test('audio preference saves retain native revisions and use focus leases instead of persistent recording',async t=>{
  const {config,owner,settings}=await fixture(t);
  let preferences={revision:1,inputs:['synthetic-microphone'],outputs:['synthetic-speaker'],listening:{enabled:false,mode:'wake'}},writes=0;
  const server=createServer(async(req,res)=>{
    assert.equal(req.url,'/api/settings');
    let raw='';for await(const chunk of req)raw+=chunk;
    const next=JSON.parse(raw);assert.equal(next.revision,preferences.revision);assert.equal(next.listening.enabled,false);
    preferences={...next,revision:next.revision+1};writes++;res.setHeader('Content-Type','application/json');res.end(JSON.stringify(preferences));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const shared=await settings.shared();shared.claraAudio={baseUrl:'http://127.0.0.1:'+server.address().port,token:'fixture'};
  await writeFile(join(config.piDefaultsDir,'settings.json'),JSON.stringify(shared));
  const first=await settings.audio(owner,{settings:{...preferences,listening:{enabled:true,mode:'wake'}},autoPlay:false});
  assert.equal(first.settings.listening.enabled,true);assert.equal(first.settings.revision,2);
  await settings.audio(owner,{settings:first.settings,autoPlay:false});assert.equal(writes,2);
  assert.equal((await settings.shared()).claraAudio.listeningEnabled,true);
});
