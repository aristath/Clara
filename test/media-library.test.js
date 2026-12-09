import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { createClara } from '../src/application.js';

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'clara-media-')),calls=[],jobs=[];
  const service=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=raw?JSON.parse(raw):undefined;calls.push({path:req.url,method:req.method,body,token:req.headers.authorization});
    res.setHeader('Content-Type','application/json');
    if(req.url==='/api/capabilities')res.end(JSON.stringify({defaultModel:'example',models:[{id:'example',name:'Example image model',available:true,mediaType:'image',references:{images:1},defaultPresets:[],presets:[],fields:[{key:'seed',label:'Seed',type:'integer',min:-1}]}]}));
    else if(req.url==='/api/catalog/characters')res.end('{"items":[]}');
    else if(req.url.startsWith('/api/jobs?'))res.end(JSON.stringify({items:jobs,total:jobs.length}));
    else if(req.url==='/api/jobs'&&req.method==='POST'){jobs.push({id:body.requestId,status:'queued',progress:0,promptPreview:body.prompt});res.end(JSON.stringify(jobs.at(-1)));}
    else if(req.url.endsWith('/variation'))res.end('{"id":"new-render","status":"queued"}');
    else if(req.url.endsWith('/reference'))res.end('{"id":"published"}');
    else if(req.method==='DELETE'&&req.url==='/api/jobs/stale'){res.statusCode=404;res.end('{"error":"Job not found"}');}
    else if(req.method==='DELETE')res.end('{"removed":true}');
    else {res.statusCode=404;res.end('{"error":"Unknown controlled endpoint"}');}
  });
  service.listen(0,'127.0.0.1');await once(service,'listening');
  const app=await createClara({dataRoot:root,piDefaultsDir:join(root,'pi-global'),host:'127.0.0.1',tasks:{enabled:false},imageWorkbench:{baseUrl:`http://127.0.0.1:${service.address().port}`}});
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  const base=`http://127.0.0.1:${app.server.address().port}`;
  t.after(async()=>{await app.close();await new Promise(resolve=>service.close(resolve));await rm(root,{recursive:true,force:true});});
  async function api(path,method='GET',value,cookie=owner){
    const response=await fetch(base+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(value!==undefined?{'Content-Type':'application/json'}:{})},body:value===undefined?undefined:JSON.stringify(value),redirect:'manual'});
    return {response,value:await response.json()};
  }
  let owner;
  const setup=await api('/api/auth/setup','POST',{id:'owner',password:'controlled password'},'');owner=setup.response.headers.get('set-cookie').split(';')[0];
  const profile=await app.profiles.initialize({id:'owner',admin:true});
  const settings=JSON.parse((await profile.guard.read('.pi/settings.json')).toString());
  await profile.guard.write('.pi/settings.json',JSON.stringify({...settings,imageWorkbench:{token:'owner-token'}}));
  return {root,base,app,api,owner,calls,workspace:join(root,'users/owner')};
}

test('media ownership, metadata, range previews, uploads and deletion operate on current files',async t=>{
  const {root,base,workspace,api,owner}=await fixture(t);
  await api('/api/accounts','POST',{id:'member',password:'member password'});
  const login=await api('/api/auth/login','POST',{id:'member',password:'member password'},'');
  const member=login.response.headers.get('set-cookie').split(';')[0];
  const upload=await fetch(base+'/api/media/upload?name=notes.txt',{method:'POST',headers:{Cookie:owner},body:'<script>private data</script>'});
  assert.equal(upload.status,201);const asset=await upload.json();
  assert.equal((await api('/api/media')).value.total,1);
  assert.equal((await api('/api/media/'+asset.id,'GET',undefined,member)).response.status,404);
  const stale=await fetch(base+asset.url,{headers:{Cookie:member}});assert.equal(stale.status,409);
  await symlink(join(root,'users/member/SOUL.md'),join(workspace,'media','foreign.txt'));
  const listing=await api('/api/media');assert.equal(listing.value.total,1);
  const partial=await fetch(base+asset.url,{headers:{Cookie:owner,Range:'bytes=8-14'}});assert.equal(partial.status,206);assert.equal(await partial.text(),'private');
  assert.equal((await fetch(base+asset.url,{headers:{Cookie:owner,Range:'bytes=100-'}})).status,416);
  await api('/api/media/'+asset.id,'PATCH',{filename:'renamed.txt',description:'A document',people:['Person'],tags:['current','current']});
  const found=await api('/api/media?search=current');assert.equal(found.value.items.length,1);assert.deepEqual(found.value.items[0].tags,['current']);
  assert.equal((await api('/api/media/'+asset.id,'PATCH',{filename:'../escape'})).response.status,400);
  const original=join(workspace,'uploads',Buffer.from(asset.id,'base64url').toString().split('/')[1],'notes.txt');
  assert.equal((await readFile(original,'utf8')),'<script>private data</script>');
  assert.equal((await fetch(base+asset.url+'&text=1',{headers:{Cookie:owner}})).headers.get('content-type'),'text/plain; charset=utf-8');
  await api('/api/media/'+asset.id,'DELETE');await assert.rejects(stat(original),{code:'ENOENT'});
  assert.equal((await api('/api/media/'+asset.id,'DELETE')).response.status,200);
});

test('published Workbench outputs are read in place and generation stays owner scoped',async t=>{
  const {workspace,api,base,owner,calls}=await fixture(t);
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlL6WQAAAAASUVORK5CYII=','base64');
  await writeFile(join(workspace,'media/published.png'),image);
  await writeFile(join(workspace,'media/published.meta.json'),JSON.stringify({id:'published',requestId:'published',status:'succeeded',createdAt:'2026-01-01',output:{name:'published.png'},resolved:{prompt:'Final prompt',model:'model.safetensors',settings:{seed:42,width:1,height:1},adapters:[],files:{'secret implementation':'not for the modal'}}}));
  const before=await stat(join(workspace,'media/published.png')),inventory=await readdir(join(workspace,'media'));
  const listing=await api('/api/media');const row=listing.value.items[0];assert.equal(listing.value.total,1);assert.ok(row.canRegenerate);
  const detail=(await api('/api/media/'+row.id)).value;assert.equal(detail.request.seed,42);assert.equal(detail.request.files,undefined);
  await fetch(base+row.url,{headers:{Cookie:owner}}).then(r=>r.arrayBuffer());
  assert.deepEqual(await readdir(join(workspace,'media')),inventory);assert.equal((await stat(join(workspace,'media/published.png'))).ino,before.ino);
  await api('/api/media/'+row.id+'/regenerate','POST',{requestId:'fresh'});
  await api('/api/media/'+row.id+'/reference','POST');
  assert.equal((await api('/api/media/generator/jobs','POST',{outputDir:'/elsewhere',prompt:'test'})).response.status,400);
  await api('/api/media/'+row.id,'DELETE');
  assert.deepEqual(calls.map(c=>[c.method,c.path]),[['POST','/api/jobs/published/variation'],['POST','/api/jobs/published/reference'],['DELETE','/api/jobs/published']]);
  assert.ok(calls.every(c=>c.token==='Bearer owner-token'));
});

test('the media page previews, edits, uploads, queues and deletes without inference', {timeout:25000},async t=>{
  const {base,owner,calls}=await fixture(t);
  const browser=await chromium.launch({executablePath:(process.env.CHROME_PATH||'/usr/bin/google-chrome'),headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:844}});
  const [name,value]=owner.split('=');await context.addCookies([{name,value,url:base}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base+'/media');await page.getByText('No files match these filters.').waitFor();
  await page.locator('#file-picker').setInputFiles({name:'example.txt',mimeType:'text/plain',buffer:Buffer.from('Example text')});
  await page.getByRole('button',{name:'Preview example.txt'}).waitFor();
  await page.getByRole('button',{name:'Preview example.txt'}).click();await page.getByText('Example text',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Edit details',exact:true}).click();await page.getByLabel('Description',{exact:true}).fill('Edited from the library');
  await page.getByRole('button',{name:'Save details'}).click();await page.getByText('Edited from the library',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Close preview'}).click();
  await page.getByLabel('Library options').click();await page.getByRole('button',{name:'Create media',exact:true}).click();
  await page.getByLabel('Model',{exact:true}).selectOption('example');await page.getByLabel('Prompt',{exact:true}).fill('A ceramic bowl');
  await page.getByRole('button',{name:'Create',exact:true}).click();await page.getByText(/A ceramic bowl: queued/).waitFor();
  assert.equal(calls.find(c=>c.method==='POST'&&c.path==='/api/jobs').body.prompt,'A ceramic bowl');
  await page.getByLabel('Select example.txt',{exact:true}).check();await page.getByRole('button',{name:'Delete selected'}).click();
  await page.getByRole('button',{name:'Delete files',exact:true}).click();await page.getByText('No files match these filters.').waitFor();
  await page.screenshot({path:'/tmp/clara-media-library-mobile.png'});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);assert.deepEqual(errors,[]);
});

test('preview arrows cross pages and Space plays, loops and pauses video without affecting editors', {timeout:15000},async t=>{
  const {base,owner,workspace,api}=await fixture(t);
  await Promise.all(Array.from({length:61},(_,i)=>writeFile(join(workspace,'media',`note-${i}.txt`),'Note '+i)));
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=black:s=16x16:r=5','-t','0.4','-c:v','libvpx','-threads','1',join(workspace,'media','clip.webm')]);
  const items=[...(await api('/api/media')).value.items,...(await api('/api/media?offset=60')).value.items];
  const browser=await chromium.launch({executablePath:(process.env.CHROME_PATH||'/usr/bin/google-chrome'),headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();const [name,value]=owner.split('=');await context.addCookies([{name,value,url:base}]);
  const page=await context.newPage();page.setDefaultTimeout(3000);const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base+'/media');
  await page.getByRole('button',{name:'Preview '+items[0].filename,exact:true}).click();
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('ArrowLeft');assert.equal(await page.locator('#preview-title').textContent(),items[0].filename);
  await page.keyboard.press('ArrowRight');await page.waitForFunction(name=>document.querySelector('#preview-title').textContent===name,items[1].filename);
  await page.keyboard.press('ArrowLeft');await page.waitForFunction(name=>document.querySelector('#preview-title').textContent===name,items[0].filename);
  await page.getByRole('button',{name:'Close preview'}).click();
  await page.getByRole('button',{name:'Preview '+items[59].filename,exact:true}).click();
  await page.getByRole('dialog').waitFor();
  // Crossing the end loads the next page instead of a page break.
  await page.keyboard.press('ArrowRight');await page.waitForFunction(name=>document.querySelector('#preview-title').textContent===name,items[60].filename);
  await page.keyboard.press('ArrowRight');await page.waitForFunction(name=>document.querySelector('#preview-title').textContent===name,items[61].filename);
  await page.keyboard.press('ArrowRight');assert.equal(await page.locator('#preview-title').textContent(),items[61].filename);
  await page.keyboard.press('ArrowLeft');await page.waitForFunction(name=>document.querySelector('#preview-title').textContent===name,items[60].filename);
  await page.keyboard.press('ArrowLeft');await page.waitForFunction(name=>document.querySelector('#preview-title').textContent===name,items[59].filename);
  await page.getByRole('button',{name:'Close preview'}).click();
  await page.getByRole('button',{name:'Preview clip.webm',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#preview-content video')?.readyState>=2);
  assert.equal(await page.locator('#preview-content video').evaluate(video=>video.paused),true);
  await page.keyboard.press('Space');
  await page.waitForFunction(()=>{const v=document.querySelector('#preview-content video');return !v.paused&&v.currentTime>0.05&&v.loop;});
  await page.locator('#preview-content video').evaluate(video=>video.currentTime=video.duration-0.04);
  await page.waitForFunction(()=>{const v=document.querySelector('#preview-content video');return !v.paused&&v.currentTime<v.duration/2;});
  await page.keyboard.press('Space');assert.equal(await page.locator('#preview-content video').evaluate(video=>video.paused),true);
  await page.getByRole('button',{name:'Edit details',exact:true}).click();
  await page.getByLabel('Description',{exact:true}).fill('Description');await page.keyboard.press('ArrowRight');await page.keyboard.press('Space');
  assert.equal(await page.getByLabel('Description',{exact:true}).inputValue(),'Description ');
  assert.equal(await page.locator('#preview-title').textContent(),'clip.webm');
  assert.equal(await page.locator('#preview-content video').evaluate(video=>video.paused),true);
  assert.deepEqual(errors,[]);
});

test('a published file whose job record is gone still deletes', async t => {
  const {base,workspace,api}=await fixture(t);
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=black:s=16x16:r=1','-frames:v','1','-y',join(workspace,'media','stale.png')]);
  await writeFile(join(workspace,'media','stale.meta.json'),JSON.stringify({id:'stale',status:'succeeded',output:{name:'stale.png'}}));
  await writeFile(join(workspace,'media','stale.meta.json'),JSON.stringify({id:'stale',status:'succeeded',output:{name:'stale.png'}}));
  await writeFile(join(workspace,'media','notes.json'),JSON.stringify({text:'a request dump'}));
  const listed=await api('/api/media');
  assert.equal(listed.value.items.some(item=>item.filename==='notes.json'),false,'a json sidecar is not media');
  const row=listed.value.items.find(item=>item.filename==='stale.png');
  assert.ok(row,'the orphaned output should be listed');
  const removed=await api('/api/media/'+row.id,'DELETE');
  assert.equal(removed.response.status,200,removed.value.error);
  await assert.rejects(stat(join(workspace,'media','stale.png')),/ENOENT/);
  assert.equal((await api('/api/media')).value.items.some(item=>item.filename==='stale.png'),false);
});
