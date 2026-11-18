import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Profiles } from '../src/profiles.js';
import { TaskScheduler } from '../packages/pi-subconscious/src/tasks.js';
import { runTask } from '../packages/pi-subconscious/src/task-runner.js';

test('native task workers use each owner’s SOUL and permissions with the shared model, with fresh or continuing sessions', { timeout: 30000 }, async t => {
  const root=await mkdtemp(join(tmpdir(),'clara-native-tasks-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const defaults=join(root,'defaults'), provider=join(root,'provider');
  await mkdir(defaults);await mkdir(provider);
  await writeFile(join(provider,'package.json'),JSON.stringify({name:'controlled-task-provider',type:'module',pi:{extensions:['./index.js']}}));
  const ai=fileURLToPath(import.meta.resolve('@earendil-works/pi-ai'));
  await writeFile(join(provider,'index.js'),`
    import {appendFileSync,writeFileSync,existsSync} from 'node:fs';
    import {join} from 'node:path';
    import {createAssistantMessageEventStream} from ${JSON.stringify(ai)};
    export default api=>{
      let cwd;
      api.on('session_start',(_event,ctx)=>{cwd=ctx.cwd;});
      api.registerTool({name:'controlled_wait',label:'Controlled wait',description:'A bounded controlled tool.',parameters:{type:'object',properties:{}},execute:async()=>{
        writeFileSync(join(cwd,'tasks/tool-started'),'started');
        const deadline=Date.now()+5000;
        while(!existsSync(join(cwd,'tasks/tool-release'))){if(Date.now()>deadline)throw new Error('Controlled tool timed out');await new Promise(resolve=>setTimeout(resolve,10));}
        return {content:[{type:'text',text:'Controlled tool finished.'}]};
      }});
      api.registerProvider('controlled',{
        api:'controlled-tasks',apiKey:'controlled-key',baseUrl:'https://controlled.invalid',
        models:['alpha','beta'].map(id=>({id,name:id,reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32768,maxTokens:4096})),
        streamSimple(model,context){
          appendFileSync(join(cwd,'tasks/observed.jsonl'),JSON.stringify({model:model.id,songya:api.getSettings().songya,system:JSON.stringify(context.messages.filter(x=>x.role==='system')),users:context.messages.filter(x=>x.role==='user').length,tools:context.messages.filter(x=>x.role==='system').flatMap(x=>x.toolsAdded??[]).map(x=>x.name)})+'\\n');
          const stream=createAssistantMessageEventStream();
          const message={role:'assistant',content:[{type:'text',text:'Controlled task completed.'}],api:model.api,provider:model.provider,model:model.id,usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};
          const boundary=JSON.stringify(context.messages.findLast(x=>x.role==='user')).includes('EXERCISE_TOOL_BOUNDARY');
          if(boundary&&!context.messages.some(x=>x.role==='toolResult'&&x.toolName==='controlled_wait')){
            message.content=[{type:'toolCall',id:'controlled-call',name:'controlled_wait',arguments:{}}];message.stopReason='toolUse';
          }
          queueMicrotask(()=>{stream.push({type:'done',reason:message.stopReason==='toolUse'?'toolUse':'stop',message});stream.end(message);});return stream;
        }
      });
    };
  `);
  await writeFile(join(defaults,'settings.json'),JSON.stringify({defaultProvider:'controlled',defaultModel:'alpha',cacheWarming:'off',retry:{enabled:false},compaction:{enabled:false}}));
  await writeFile(join(defaults,'models.json'),JSON.stringify({providers:{controlled:{api:'openai-completions',baseUrl:'https://controlled.invalid',apiKey:'controlled-key',models:['alpha','beta'].map(id=>({id,contextWindow:32768,maxTokens:4096}))}}}));
  const packages=[fileURLToPath(new URL('../packages/pi-modular-soul/',import.meta.url)),fileURLToPath(new URL('../packages/pi-subconscious/',import.meta.url)),provider];
  const profiles=new Profiles({dataRoot:root,piDefaultsDir:defaults,packages,regularPackages:packages,modules:{subconscious:{enabled:true},modularSoul:{enabled:true}},defaultSoul:fileURLToPath(new URL('../defaults/SOUL.md',import.meta.url))});
  const users=[{id:'alpha',admin:true},{id:'beta',admin:false}].map(user=>({...user,folder:profiles.folder(user.id)}));
  const contexts=new Map();
  const source=session=>`/**\n * @every 5m\n * @mode inference\n * @session ${session}\n */\nexport default 'A controlled scheduled request.';`;
  for(const user of users){
    const context=await profiles.context(user);contexts.set(user.id,context);
    await profiles.soul(user,'You are the synthetic '+user.id+' profile. SOUL_MARKER_'+user.id.toUpperCase()+'.');
    const settings=await profiles.settings(user);settings.defaultModel=user.id;await profiles.settings(user,settings);
    await writeFile(join(user.folder,'tasks/example.js'),source('continue'));
  }
  let time=Date.now();
  const scheduler=new TaskScheduler({users:async()=>users,prepare:async user=>({...contexts.get(user.id),taskLockDir:join(root,'task-lock')}),execute:runTask,now:()=>time});
  t.after(()=>scheduler.close());
  await scheduler.pending();time+=300001;
  await scheduler.tick();await scheduler.tick();
  const saved=async user=>JSON.parse(await readFile(join(user.folder,'.pi/runtime/tasks.json'),'utf8')).tasks['example.js'].sessionFile;
  const original=await Promise.all(users.map(saved));
  time+=300001;await scheduler.tick();await scheduler.tick();
  assert.deepEqual(await Promise.all(users.map(saved)),original);
  await writeFile(join(users[0].folder,'tasks/example.js'),source('fresh'));
  time+=300001;await scheduler.tick();
  assert.notEqual(await saved(users[0]),original[0]);
  for(const user of users){
    const rows=(await readFile(join(user.folder,'tasks/observed.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    assert.deepEqual(rows.map(row=>row.users),user.id==='alpha'?[1,2,1]:[1,2]);
    for(const row of rows){
      assert.equal(row.model,'alpha');assert(row.system.includes('SOUL_MARKER_'+user.id.toUpperCase()));
      assert(!row.system.includes('SOUL_MARKER_'+(user.id==='alpha'?'BETA':'ALPHA')));
      assert.equal(row.tools.includes('bash'),user.admin);
    }
  }
  assert.equal(scheduler.errors.size,0);
  // Exercise the real tool boundary, not just scheduler admission.
  for(const user of users)await unlink(join(user.folder,'tasks/example.js'));
  const owner=users[0];
  await writeFile(join(owner.folder,'tasks/boundary.js'),source('fresh').replace('A controlled scheduled request.','EXERCISE_TOOL_BOUNDARY'));
  await scheduler.pending();time+=300001;
  const before=(await readFile(join(owner.folder,'tasks/observed.jsonl'),'utf8')).trim().split('\n').length;
  const running=scheduler.tick();
  for(let tries=0;tries<500&&!existsSync(join(owner.folder,'tasks/tool-started'));tries++)await delay(10);
  assert(existsSync(join(owner.folder,'tasks/tool-started')));
  assert.equal(scheduler.gate.active.kind,'tool');
  let admitted=false;
  const frontend=scheduler.gate.foreground('frontend',{pid:process.pid,busy:true}).then(()=>{admitted=true;});
  await delay(10);assert.equal(admitted,false);
  await writeFile(join(owner.folder,'tasks/tool-release'),'finish');await frontend;
  const during=(await readFile(join(owner.folder,'tasks/observed.jsonl'),'utf8')).trim().split('\n').length;
  assert.equal(during,before+1);
  scheduler.gate.remove('frontend');await running;
  assert.equal((await readFile(join(owner.folder,'tasks/observed.jsonl'),'utf8')).trim().split('\n').length,before+2);
  assert.equal(scheduler.errors.size,0);

  await unlink(join(owner.folder,'tasks/boundary.js'));
  await writeFile(join(owner.folder,'task-soul.md'),'You are the synthetic task identity. SOUL_MARKER_TASK.');
  const profilePath=join(owner.folder,'.pi/settings.json'), sharedPath=join(defaults,'settings.json');
  const profileBefore=await readFile(profilePath,'utf8'),sharedBefore=await readFile(sharedPath,'utf8');
  const overrides={
    modularSoul:{defaultSoul:'task',souls:{task:'./task-soul.md'}},
    songya:[{user:'task',store:'./task-memory',recallEnabled:false}],
    defaultTools:['read'],defaultModel:'beta',
  };
  await writeFile(join(owner.folder,'tasks/overrides.js'),source('fresh')+`\nexport const settings = ${JSON.stringify(overrides)};`);
  await scheduler.pending();time+=300001;await scheduler.tick();
  assert.equal(scheduler.errors.size,0);
  const observed=JSON.parse((await readFile(join(owner.folder,'tasks/observed.jsonl'),'utf8')).trim().split('\n').at(-1));
  assert(observed.system.includes('SOUL_MARKER_TASK'));
  assert(!observed.system.includes('SOUL_MARKER_ALPHA'));
  assert.deepEqual(observed.songya,overrides.songya);
  assert.equal(observed.model,'alpha');
  assert.equal(observed.tools.includes('bash'),false);
  assert.equal(await readFile(profilePath,'utf8'),profileBefore);
  assert.equal(await readFile(sharedPath,'utf8'),sharedBefore);
});
