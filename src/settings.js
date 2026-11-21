import { readFile, readdir, unlink, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { piRequest } from './pi.js';
import { parseSoul } from '../packages/pi-modular-soul/src/document.js';
import { taskHeader } from '../packages/pi-subconscious/src/tasks.js';
import { problem, userID } from './accounts.js';
import { sharedDirectory, sharedSettingsPath } from './preferences.js';
import { publishJSON, serial } from './storage.js';
import { audioRequest } from './audio-client.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const hash = text => createHash('sha256').update(text).digest('hex');
const json = (res,value,status=200) => { res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value)); };
const admin = user => { if(!user.admin)throw problem(403,'Administrator access is required.'); };
const allowedPersonal = new Set(['defaultThinkingLevel','imageWorkbench']);
const readJSON = async (path,missing={}) => { try{return JSON.parse(await readFile(path,'utf8'));}catch(e){if(e.code==='ENOENT')return missing;throw e;} };

export class Settings {
  write = serial();
  constructor(config, profiles, accounts, changed) {Object.assign(this,{config,profiles,accounts,changed});}
  async shared(){return readJSON(sharedSettingsPath(this.config));}
  async profile(user){return (await this.profiles.initialize(user)).settings;}
  async modelData(){
    const user = (await this.users()).find(user => user.admin && !user.disabled);
    if (!user) return { models: [], defaults: { compaction: {}, retry: {} } };
    const { workspace } = await this.profiles.initialize(user);
    return (this.config.requestPi ?? piRequest)({ workspace, agentDir: sharedDirectory(this.config), piCommand: this.config.piCommand }, 'settings');
  }
  async models(){ return (await this.modelData()).models; }
  async connections(user,input){
    admin(user);
    const path=join(sharedDirectory(this.config),'models.json');
    const current=await readJSON(path,{providers:{}}),revision=hash(JSON.stringify(current));
    if(input===undefined)return {document:current,hash:revision};
    return this.write(async()=>{
      if(input.hash!==hash(JSON.stringify(await readJSON(path,{providers:{}}))))throw problem(409,'Connections changed. Reload before saving.');
      const document=input.document;
      if(!document||typeof document!=='object'||Array.isArray(document)||!document.providers||typeof document.providers!=='object'||Array.isArray(document.providers))throw problem(400,'Provide named Pi connections.');
      for(const [id,provider] of Object.entries(document.providers)){
        if(!id.trim()||!provider||typeof provider!=='object'||Array.isArray(provider))throw problem(400,'Each connection needs an ID and settings.');
        if(provider.baseUrl){try{if(!['http:','https:'].includes(new URL(provider.baseUrl).protocol))throw Error();}catch{throw problem(400,'Use an HTTP(S) connection URL.');}}
        if(provider.models!==undefined){
          if(!Array.isArray(provider.models)||provider.models.some(m=>!m||typeof m.id!=='string'||!m.id.trim()))throw problem(400,'Each model needs an ID.');
          if(new Set(provider.models.map(m=>m.id)).size!==provider.models.length)throw problem(400,'Model IDs must be unique within a connection.');
          for(const m of provider.models)for(const key of ['contextWindow','maxTokens'])if(m[key]!==undefined&&(!Number.isInteger(m[key])||m[key]<1))throw problem(400,'Token limits must be positive whole numbers.');
        }
      }
      const shared=await this.shared(),selected=current.providers?.[shared.defaultProvider];
      if(selected){
        const next=document.providers[shared.defaultProvider];
        if(!next||selected.models?.some(m=>m.id===shared.defaultModel)&&!next.models?.some(m=>m.id===shared.defaultModel))throw problem(400,'Choose another shared default before removing its connection or model.');
      }
      await publishJSON(path,document);this.pending=true;this.changed();
      return {saved:true,pending:true,hash:hash(JSON.stringify(document))};
    });
  }
  async view(user){
    const { defaults, models } = await this.modelData();
    const shared=await this.shared(),personal=await this.profile(user);
    const result={user,personal:{defaultThinkingLevel:personal.defaultThinkingLevel??'',imageWorkbench:{characterId:personal.imageWorkbench?.characterId??''}},
      model:{provider:shared.defaultProvider,id:shared.defaultModel},defaults,pending:this.pending===true};
    if(user.admin){const application=await this.application();Object.assign(result,{shared,sharedHash:hash(JSON.stringify(shared)),application,applicationHash:hash(JSON.stringify(application)),users:await this.users(),models,links:{songya:personal.songya?.[0]?.adminUrl}});}
    else result.models=models.filter(m=>m.provider===shared.defaultProvider&&m.id===shared.defaultModel);
    return result;
  }
  async application(){return readJSON(this.config.configPath,{});}
  async users(){return Object.values((await this.accounts.read()).users).map(({id,label,admin,disabled})=>({id,label,admin,disabled}));}
  async save(user,input){
    return this.write(async()=>{
      if(input.shared!==undefined||input.application!==undefined)admin(user);
      if(input.shared!==undefined&&input.sharedHash!==hash(JSON.stringify(await this.shared())))throw problem(409,'Shared settings changed. Reload before saving.');
      if(input.application!==undefined&&input.applicationHash!==hash(JSON.stringify(await this.application())))throw problem(409,'Clara configuration changed. Reload before saving.');
      if(input.personal){
        if(Object.keys(input.personal).some(k=>!allowedPersonal.has(k)))throw problem(403,'This preference is administrator-controlled.');
        if(input.personal.imageWorkbench&&Object.keys(input.personal.imageWorkbench).some(k=>k!=='characterId'))throw problem(403,'Only the character preference can be changed here.');
        if(input.personal.defaultThinkingLevel!=null&&!['off','minimal','low','medium','high','xhigh','max'].includes(input.personal.defaultThinkingLevel))throw problem(400,'Choose a supported thinking level.');
        if(input.personal.imageWorkbench?.characterId!==undefined&&typeof input.personal.imageWorkbench.characterId!=='string')throw problem(400,'Choose a character ID.');
        const {guard,settings}=await this.profiles.initialize(user);
        const personal={...settings,...input.personal,imageWorkbench:{...settings.imageWorkbench,...input.personal.imageWorkbench}};
        if(personal.defaultThinkingLevel===null)delete personal.defaultThinkingLevel;
        await guard.write('.pi/settings.json',JSON.stringify(personal,null,2)+'\n');
      }
      if(input.shared!==undefined){
        const value=input.shared;
        if(!value||typeof value!=='object'||Array.isArray(value))throw problem(400,'Pi settings must be a JSON object.');
        if(value.messageTime?.timeZone){try{new Intl.DateTimeFormat('en',{timeZone:value.messageTime.timeZone});}catch{throw problem(400,'Choose a valid timezone.');}}
        if(value.defaultModel){const models=await this.models();if(!models.some(m=>m.provider===value.defaultProvider&&m.id===value.defaultModel))throw problem(400,'Choose a configured model.');}
        await publishJSON(sharedSettingsPath(this.config),value);
      }
      if(input.application!==undefined){
        const value=input.application;
        if(!value||typeof value!=='object'||Array.isArray(value))throw problem(400,'Clara configuration must be a JSON object.');
        await publishJSON(this.config.configPath,value);
      }
      this.pending=true;this.changed();return {saved:true,pending:true};
    });
  }
  async soul(user,input){
    const text=await this.profiles.soul(user);
    if(input===undefined)return {text,hash:hash(text??''),document:parseSoul(text??'',true)};
    return this.write(async()=>{
      const current=await this.profiles.soul(user);
      if(input.hash!==hash(current??''))throw problem(409,'SOUL changed while you were editing it. Reload before saving.');
      if(typeof input.text!=='string')throw problem(400,'SOUL must be text.');
      const document=parseSoul(input.text,true);await this.profiles.soul(user,input.text);return {text:input.text,hash:hash(input.text),document};
    });
  }
  async owner(id){const state=await this.accounts.read();const user=state.users[userID(id)];if(!user)throw problem(404,'User not found.');await this.profiles.initialize(user);return user;}
  async tools(user,owner){
    admin(user);const target=await this.owner(owner),context=await this.context(target),chat=await context.hub.ready();
    const tools = await chat.invoke('tools');
    const document=await readJSON(join(this.profiles.folder(target.id),'.pi/mcp.json'),{mcpServers:{}});
    return {tools,mcpServers:document.mcpServers??{},hash:hash(JSON.stringify(document))};
  }
  async servers(user,owner,input){
    admin(user);const target=await this.owner(owner),path=join(this.profiles.folder(target.id),'.pi/mcp.json');
    const value=input.mcpServers;if(!value||typeof value!=='object'||Array.isArray(value))throw problem(400,'MCP servers must be a JSON object.');
    for(const [name,server]of Object.entries(value)){
      if(!/^[\w.-]+$/.test(name)||!server||typeof server!=='object'||Array.isArray(server))throw problem(400,'Use a named MCP server object.');
      if(server.url){try{if(!['http:','https:'].includes(new URL(server.url).protocol))throw Error();}catch{throw problem(400,'Use an HTTP(S) MCP address.');}}
      else if(typeof server.command!=='string'||!server.command.trim())throw problem(400,'An MCP server needs a URL or command.');
      server.exposure ??= 'deferred';
    }
    const document=await readJSON(path,{mcpServers:{}});
    if(input.hash!==hash(JSON.stringify(document)))throw problem(409,'MCP connections changed. Reload before saving.');
    const saved={...document,mcpServers:value};
    await publishJSON(path,saved);this.pending=true;this.changed();return {saved:true,hash:hash(JSON.stringify(saved))};
  }
  async audio(user,input){
    if(input)return this.write(()=>this.saveAudio(user,input));
    admin(user);const shared=await this.shared(),config=shared.claraAudio;
    const [settings,inputs,outputs,status]=await Promise.all([audioRequest(config,'settings'),audioRequest(config,'devices/inputs'),audioRequest(config,'devices/outputs'),audioRequest(config,'config')]);
    return {settings:{...settings,listening:{...settings.listening,enabled:config.listeningEnabled===true}},devices:{inputs:inputs.inputs??[],outputs:outputs.outputs??[]},autoPlay:config.autoPlay!==false,physicalEnabled:status.physicalEnabled,editorUrl:'/services/audio/'};
  }
  async saveAudio(user,input){
      admin(user);const shared=await this.shared(),config=shared.claraAudio;
      const next={...input.settings,listening:{...input.settings?.listening,enabled:false}};
      const settings=await audioRequest(config,'settings','PUT',next);
      shared.claraAudio={...config,autoPlay:input.autoPlay===true,listeningEnabled:input.settings?.listening?.enabled===true};
      await publishJSON(sharedSettingsPath(this.config),shared);this.pending=true;this.changed();return {saved:true,settings:{...settings,listening:{...settings.listening,enabled:shared.claraAudio.listeningEnabled}}};
  }
  async audioHTTP(req,res,url,user,body){
    admin(user);const config=(await this.shared()).claraAudio;
    const enabled=this.config.modules?.audio?.enabled===true&&!!config?.baseUrl&&!!config?.token;
    if(url.pathname==='/api/audio/state'&&req.method==='GET'&&!enabled){json(res,{available:false,enabled:false});return true;}
    if(!enabled)throw problem(409,'Audio integration is disabled.');
    const output=url.pathname.match(/^\/api\/audio\/output\/([a-zA-Z0-9_-]+)$/);
    if(output&&['GET','HEAD'].includes(req.method)){
      const upstream=await fetch(config.baseUrl.replace(/\/+$/,'')+'/api/jobs/'+output[1]+'/output',{method:req.method,headers:{Authorization:'Bearer '+config.token,...(req.headers.range?{Range:req.headers.range}:{})},redirect:'error',signal:AbortSignal.timeout(30000)});
      for(const key of ['content-type','content-length','content-range','accept-ranges'])if(upstream.headers.has(key))res.setHeader(key,upstream.headers.get(key));
      res.setHeader('Content-Security-Policy',"default-src 'none'; sandbox");res.writeHead(upstream.status);
      if(req.method==='HEAD'||!upstream.body)res.end();else await pipeline(Readable.fromWeb(upstream.body),res);return true;
    }
    if((url.pathname==='/api/audio/state'&&req.method==='GET')||(url.pathname==='/api/audio/focus'&&req.method==='POST')){
      const input=req.method==='POST'?await body(req):Object.fromEntries(url.searchParams);
      const post=req.method==='POST';
      if(post&&(typeof input.clientId!=='string'||!/^[a-zA-Z0-9_-]{16,96}$/.test(input.clientId)))throw problem(400,'Invalid audio client.');
      const claim=target=>audioRequest(config,'listening/claim','POST',{clientId:input.clientId,consumer:input.clientId,sequence:input.sequence,createdAt:Date.now(),...target});
      if(post&&input.release===true){json(res,await claim({target:null}));return true;}
      const context=await this.context(user),chat=await context.hub.ready(input.chat);
      const previous=context.hub.saved.listening;
      const choice=previous?.key===chat.key?{...previous}:{key:chat.key,mode:'disabled',paused:false};
      const configure=post&&(input.mode!==undefined||input.paused!==undefined);
      if(input.mode!==undefined){
        if(!['disabled','wake','always-on'].includes(input.mode))throw problem(400,'Choose disabled, wake or always-on listening.');
        choice.mode=input.mode;choice.paused=false;
      }
      if(input.paused!==undefined){if(typeof input.paused!=='boolean')throw problem(400,'Paused must be a boolean.');choice.paused=input.paused;}
      let accepted=false;
      if(post){
        if(choice.mode==='disabled'||(!configure&&config.listeningEnabled!==true))({accepted}=await claim({target:null}));
        else ({accepted}=await claim({target:chat.state.session.sessionId,mode:choice.mode,paused:choice.paused||input.playback===true,claim:input.claim===true}));
        if(configure&&(accepted||choice.mode==='disabled')){
          context.hub.saved.listening=choice;await context.hub.persist();
          if(choice.mode!=='disabled'&&config.listeningEnabled!==true)await this.write(async()=>{
            const shared=await this.shared();shared.claraAudio={...shared.claraAudio,listeningEnabled:true};
            await publishJSON(sharedSettingsPath(this.config),shared);config.listeningEnabled=true;
          });
        }
        if(accepted){
          const events=await audioRequest(config,'events?'+new URLSearchParams({consumer:input.clientId,target:chat.state.session.sessionId}));
          for(const event of events.events??[]){
            if(event.type!=='transcript'||!event.data?.text)continue;
            const id='audio-'+event.id;
            const receipt=await chat.submit({id,sessionId:chat.state.session.sessionId,message:'[Spoken message transcribed from audio. Recognition may contain errors.]\n\n'+event.data.text},context.uploads);
            if(receipt.status==='accepted')await audioRequest(config,'events/'+encodeURIComponent(event.id)+'/ack','POST',{consumer:input.clientId});
          }
        }
      }
      const listening=await audioRequest(config,'listening');
      const mode=config.listeningEnabled===true?choice.mode:'disabled';
      const owned=listening.focus?.clientId===input.clientId&&listening.focus?.sessionId===chat.state.session.sessionId&&listening.focus?.expiresAt>Date.now();
      json(res,{available:listening.physicalEnabled!==false,enabled:config.listeningEnabled===true,mode,paused:choice.paused,defaultMode:listening.desired?.mode??'wake',owned,accepted,status:owned?listening.state:null});return true;
    }
    throw problem(404,'Audio operation not found.');
  }
  async tasks(user,owner,name,input,method){
    admin(user);const target=await this.owner(owner),{guard}=await this.profiles.initialize(target);
    if(!name){
      const names=(await guard.list('tasks')).filter(n=>/^[\w.-]+\.(js|ts)$/.test(n));
      return {items:await Promise.all(names.map(async name=>{const source=(await guard.read('tasks/'+name)).toString();try{return {name,source,...taskHeader(source)};}catch(e){return {name,source,error:e.message};}}))};
    }
    if(!/^[\w-][\w.-]*\.(js|ts)$/.test(name))throw problem(400,'Use a JS or TS filename without folders.');
    const path='tasks/'+name;
    if(method==='DELETE'){await unlink(await guard.path(path));return {deleted:true};}
    if(typeof input?.source!=='string')throw problem(400,'Task source must be text.');
    taskHeader(input.source);await guard.write(path,input.source);return {saved:true};
  }
  async configFiles(){
    const files=[{id:'application',label:'Clara',path:this.config.configPath},{id:'shared',label:'Shared Pi settings',path:sharedSettingsPath(this.config)}];
    const native=['models.json','auth.json','mcp.json','mcp-auth.json','mcp-adapter.json','web-search.json','pi-goal.json','pi-lens.json','intercom/config.json'];
    const roots=[{id:'defaults',label:'Shared Pi',path:sharedDirectory(this.config)}];
    for(const user of await this.users()){
      const path=join(this.profiles.folder(user.id),'.pi');
      files.push({id:'user:'+user.id,label:user.id+' · Pi settings',path:join(path,'settings.json')});
      roots.push({id:user.id,label:user.id,path});
    }
    const privateProfile = join(this.config.dataRoot, 'users/clara/.pi');
    try { await access(join(privateProfile, 'settings.json')); files.push({id:'subconscious-profile',label:'Subconscious · Pi settings',path:join(privateProfile, 'settings.json')}); roots.push({id:'subconscious',label:'Subconscious',path:privateProfile}); } catch(error) { if(error.code!=='ENOENT')throw error; }
    for(const root of roots)for(const file of native){const path=join(root.path,file);try{await access(path);files.push({id:root.id+':'+file,label:root.label+' · '+file,path});}catch(e){if(e.code!=='ENOENT')throw e;}}
    return files;
  }
  async advanced(user,id,input){
    admin(user);const files=await this.configFiles();if(!id)return {files:files.map(({id,label})=>({id,label}))};
    const file=files.find(f=>f.id===id);if(!file)throw problem(404,'Configuration not found.');
    if(input===undefined){const text=await readFile(file.path,'utf8').catch(e=>{if(e.code==='ENOENT')return '{}';throw e;});return {text,hash:hash(text)};}
    return this.write(async()=>{
      const current=await readFile(file.path,'utf8').catch(e=>{if(e.code==='ENOENT')return '{}';throw e;});
      if(hash(current)!==input.hash)throw problem(409,'Configuration changed. Reload before saving.');
      let value;try{value=JSON.parse(input.text);}catch{throw problem(400,'Provide valid JSON.');}
      if(!value||typeof value!=='object'||Array.isArray(value))throw problem(400,'Configuration must be a JSON object.');
      await publishJSON(file.path,value);this.pending=true;this.changed();return {saved:true,pending:true};
    });
  }
  async handle(req,res,url,user,body){
    if(url.pathname.startsWith('/api/audio/'))return this.audioHTTP(req,res,url,user,body);
    if(!url.pathname.startsWith('/api/settings'))return false;
    if(req.headers['x-clara-user']&&req.headers['x-clara-user']!==user.id)throw problem(409,'Your account changed. Reload this page.');
    const method=req.method,path=url.pathname;
    if(path==='/api/settings'){
      if(method==='GET')json(res,await this.view(user));else if(method==='PUT')json(res,await this.save(user,await body(req)));else throw problem(405,'Use GET or PUT.');
    }else if(path==='/api/settings/connections'){
      if(!['GET','PUT'].includes(method))throw problem(405,'Use GET or PUT.');json(res,await this.connections(user,method==='PUT'?await body(req):undefined));
    }else if(path==='/api/settings/soul/parse'&&method==='POST'){
      const input=await body(req);json(res,{document:parseSoul(input.text,true)});
    }else if(path==='/api/settings/soul'){
      if(!['GET','PUT'].includes(method))throw problem(405,'Use GET or PUT.');json(res,await this.soul(user,method==='PUT'?await body(req):undefined));
    }else if(path==='/api/settings/tasks'){
      if(!['GET','PUT','DELETE'].includes(method))throw problem(405,'Use GET, PUT or DELETE.');json(res,await this.tasks(user,url.searchParams.get('user'),url.searchParams.get('name'),method==='PUT'?await body(req):undefined,method));
    }else if(path==='/api/settings/tools'&&method==='GET'){
      json(res,await this.tools(user,url.searchParams.get('user')));
    }else if(path==='/api/settings/servers'&&method==='PUT'){
      json(res,await this.servers(user,url.searchParams.get('user'),await body(req)));
    }else if(path==='/api/settings/audio'){
      if(!['GET','PUT'].includes(method))throw problem(405,'Use GET or PUT.');json(res,await this.audio(user,method==='PUT'?await body(req):undefined));
    }else if(path==='/api/settings/advanced'){
      if(!['GET','PUT'].includes(method))throw problem(405,'Use GET or PUT.');json(res,await this.advanced(user,url.searchParams.get('id'),method==='PUT'?await body(req):undefined));
    }else throw problem(404,'Settings operation not found.');
    return true;
  }
}
