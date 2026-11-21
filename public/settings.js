import { codeEditor, moduleHeader } from '/editor.js';
const $=id=>document.getElementById(id), el=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
let state,editors=[],pageVersion=0;
const pages={general:'General',model:'Model',soul:'SOUL',memory:'Memory and presence',images:'Images',audio:'Audio',subconscious:'Subconscious',tools:'Tools',modules:'Modules',advanced:'Advanced'};
const personalPages=new Set(['model','soul','images']);
async function api(path,method='GET',value){
  const r=await fetch(path,{method,headers:{'X-Clara-User':state?.user.id??'',...(value!==undefined?{'Content-Type':'application/json'}:{})},body:value===undefined?undefined:JSON.stringify(value)});
  if(r.status===401){location.replace('/login');throw Error('Sign in again.');}
  const data=await r.json();if(!r.ok)throw Error(data.error??'Request failed.');return data;
}
function fail(error){$('settings-error').textContent=error.message;}
function button(text,fn){const b=el('button',text);b.type='button';b.onclick=()=>Promise.resolve().then(fn).catch(fail);return b;}
function label(text,input){const l=el('label',text);l.append(input);return l;}
function input(type,value){const n=el('input');n.type=type;if(type==='checkbox')n.checked=!!value;else n.value=value??'';return n;}
function number(value,min=0){const n=input('number',value);n.min=min;n.step=1;n.required=true;return n;}
function select(items,value){const n=el('select');for(const item of items){const option=el('option',typeof item==='string'?item:item.label);option.value=typeof item==='string'?item:item.value;n.append(option);}n.value=value??'';return n;}
function check(text,value){const row=el('label');row.className='settings-row';const n=input('checkbox',value);row.append(n,el('span',text));return row;}
function hint(text){const p=el('p',text);p.className='settings-help';return p;}
function editor(parent,language,text,changed){const box=el('div');box.className='settings-editor';parent.append(box);const e=codeEditor(box,language,text,changed);editors.push(e);return e;}
function actions(parent,...buttons){const div=el('div');div.className='settings-actions';div.append(...buttons);parent.append(div);return div;}
function form(parent,save){const f=el('form');f.className='settings-form';f.onsubmit=async e=>{e.preventDefault();$('settings-error').textContent='';const b=e.submitter;if(b)b.disabled=true;try{await save();}catch(err){fail(err);}finally{if(b)b.disabled=false;}};parent.append(f);return f;}
function saveButton(parent,text='Save'){const b=el('button',text);b.type='submit';actions(parent,b);return b;}
async function save(value){if(value.shared)value.sharedHash=state.sharedHash;if(value.application)value.applicationHash=state.applicationHash;const result=await api('/api/settings','PUT',value);$('settings-message').textContent=result.pending?'Saved. Changes will apply after current work finishes.':'Saved.';try{state=await api('/api/settings');}catch{$('settings-message').textContent='Saved. Clara is reloading; refresh to continue editing.';}}
function shared(){return structuredClone(state.shared);}
function external(parent,text,url){if(!url)return;const a=el('a',text);a.href=url;a.target='_blank';a.rel='noopener noreferrer';parent.append(a);}
function appURL(url,port,path='/'){try{const u=new URL(url??location.href,location.href);if(['localhost','127.0.0.1','::1','[::1]'].includes(u.hostname))u.hostname=location.hostname;if(!url&&port)u.port=port;u.pathname=path;return u.href;}catch{return '';}}

function general(parent){
 const f=form(parent,async()=>{const value=shared();value.messageTime={...value.messageTime,timeZone:zone.value};value.clara={...value.clara,sendMode:mode.value};await save({shared:value});});
 const zone=input('text',state.shared.messageTime?.timeZone??'');zone.required=true;zone.placeholder='Europe/Athens';
 const mode=select([{value:'followUp',label:'Queue until the current run finishes'},{value:'steer',label:'Send at Pi’s next steering boundary'}],state.shared.clara?.sendMode??'followUp');
 f.append(label('Household timezone',zone),label('Default behaviour when sending during a response',mode),hint('Messages wait in Pi’s queue until their delivery boundary.'));saveButton(f);
}
async function model(parent){
 const active=state.models.find(m=>m.provider===state.model.provider&&m.id===state.model.id);
 let picker;
 const f=form(parent,async()=>{
   const value={personal:{defaultThinkingLevel:thinking.value||null}};
   if(state.user.admin){const s=shared(),[provider,...parts]=picker.value.split('/');s.defaultProvider=provider;s.defaultModel=parts.join('/');
     s.retry={...s.retry,enabled:retryEnabled.querySelector('input').checked,maxRetries:Number(retries.value),baseDelayMs:Number(delay.value),maxAgentDelayMs:Number(maxDelay.value)};
     s.compaction={...s.compaction,enabled:compact.querySelector('input').checked,reserveTokens:Number(reserve.value),keepRecentTokens:Number(keep.value)};value.shared=s;}
   await save(value);
 });
 if(state.user.admin){picker=select(state.models.map(m=>({value:m.provider+'/'+m.id,label:m.name+' · '+m.provider})),state.model.provider+'/'+state.model.id);f.append(label('Shared default model',picker),hint('Used for new chats for everyone. Existing chats keep their selected model.'));}
 else f.append(hint('Shared model: '+(active?.name??state.model.id??'Not configured')));
 const thinking=select([{value:'',label:'Pi default'},...(active?.thinkingLevels??[]).map(value=>({value,label:value}))],state.personal.defaultThinkingLevel);
 f.append(label('Your thinking level',thinking));
 if(picker)picker.onchange=()=>{const m=state.models.find(m=>m.provider+'/'+m.id===picker.value);thinking.replaceChildren(...[{value:'',label:'Pi default'},...(m?.thinkingLevels??[]).map(value=>({value,label:value}))].map(item=>{const o=el('option',item.label);o.value=item.value;return o;}));};
 let retryEnabled,retries,delay,maxDelay,compact,reserve,keep;
 if(state.user.admin){
   const r={...state.defaults.retry,...state.shared.retry},c={...state.defaults.compaction,...state.shared.compaction};
   const retry=el('fieldset');retry.append(el('legend','Request retries'));retryEnabled=check('Retry failed model requests',r.enabled);retries=number(r.maxRetries);delay=number(r.baseDelayMs);maxDelay=number(r.maxAgentDelayMs);retry.append(retryEnabled,label('Maximum retries',retries),label('Initial delay (ms)',delay),label('Maximum delay (ms)',maxDelay));f.append(retry);
   const context=el('fieldset');context.append(el('legend','Pi context and compaction'));compact=check('Automatic compaction',c.enabled);reserve=number(c.reserveTokens);keep=number(c.keepRecentTokens);context.append(compact,label('Tokens reserved for the response',reserve),label('Recent tokens to keep uncompacted',keep),hint('Uses Pi’s native context management.'));f.append(context);
 }
 saveButton(f);
 if(state.user.admin)await connections(parent,()=>{picker.replaceChildren(...state.models.map(m=>{const o=el('option',m.name+' · '+m.provider);o.value=m.provider+'/'+m.id;return o;}));picker.value=state.model.provider+'/'+state.model.id;});
}
async function connections(parent,updated){
 const record=await api('/api/settings/connections'),document=record.document;
 const section=el('section');section.append(el('h2','LLM connections'),hint('Stored in Pi’s shared models.json. Models from all connections appear in the chat selector.'));parent.append(section);
 const picker=select(Object.keys(document.providers).map(id=>({value:id,label:document.providers[id].name||id})),Object.keys(document.providers)[0]);
 const fields=el('div');section.append(picker);
 actions(section,button('Add connection',()=>edit()),button('Edit connection',()=>edit(picker.value)));section.append(fields);
 function edit(id){
   fields.replaceChildren();const provider=structuredClone(document.providers[id]??{api:'openai-completions',models:[]});
   const f=form(fields,async()=>{
     const key=identifier.value.trim();if(!id&&Object.hasOwn(document.providers,key))throw Error('That connection ID already exists.');
     provider.name=name.value.trim()||key;
     if(url.value.trim())provider.baseUrl=url.value.trim();else delete provider.baseUrl;
     if(protocol.value)provider.api=protocol.value;else delete provider.api;
     if(token.value)provider.apiKey=token.value;else delete provider.apiKey;
     const list=JSON.parse(models.value);if(!Array.isArray(list))throw Error('Models must be a JSON list.');provider.models=list;document.providers[key]=provider;
     await persist();
   });
   const identifier=input('text',id??'');identifier.required=true;identifier.readOnly=!!id;identifier.placeholder='my-connection';
   const name=input('text',provider.name??id??''),url=input('url',provider.baseUrl??'');url.placeholder='http://host:8080/v1';
   const apis=[...new Set(['openai-completions','openai-responses','anthropic-messages','google-generative-ai','mistral-conversations',provider.api].filter(Boolean))];
   const protocol=select([{value:'',label:'Pi provider default'},...apis],provider.api??''),token=input('password',provider.apiKey??'');token.autocomplete='off';
   f.append(label('Connection ID',identifier),label('Display name',name),label('Base URL',url),label('API format',protocol),label('API key, environment variable name, or Pi key command',token),hint('Local servers can use a placeholder key such as local. Leave blank to use Pi’s existing authentication.'),label('Models',el('span')));
   const models=editor(f,'json',JSON.stringify(provider.models??[],null,2));
   f.append(hint('Each model needs an id. Optional fields include name, contextWindow, maxTokens, reasoning, and input (text/image). Other native Pi model settings are preserved.'));
   actions(f,button('Add model',()=>{
     const list=JSON.parse(models.value);if(!Array.isArray(list))throw Error('Models must be a JSON list.');
     list.push({id:''});models.value=JSON.stringify(list,null,2);
   }));
   saveButton(f,'Save connection');
   if(id)actions(f,button('Remove connection',async()=>{if(!confirm('Remove '+id+'?'))return;delete document.providers[id];await persist();}));
 }
 async function persist(){
   const saved=await api('/api/settings/connections','PUT',{document,hash:record.hash});record.hash=saved.hash;
   $('settings-message').textContent='Connections saved. Changes apply after current work finishes.';
   fields.replaceChildren();picker.replaceChildren(...Object.keys(document.providers).map(id=>{const option=el('option',document.providers[id].name||id);option.value=id;return option;}));
   try{state=await api('/api/settings');updated();}catch{$('settings-message').textContent='Connections saved. Clara is reloading; refresh to continue editing.';}
 }
}
async function soul(parent){
 let document=await api('/api/settings/soul'),selected=-1,bodyEditor;
 let writingSource=false;const f=form(parent,async()=>{document=await api('/api/settings/soul','PUT',{hash:document.hash,text:source.value});$('settings-message').textContent='SOUL saved.';buildModules();});
 const source=editor(f,'markdown',document.text??'',()=>{if(!writingSource)moduleBox.disabled=true;});
 const moduleBox=el('fieldset');moduleBox.append(el('legend','Modules'));f.append(moduleBox);
 function buildModules(){
   if(bodyEditor){bodyEditor.destroy();editors.splice(editors.indexOf(bodyEditor),1);bodyEditor=undefined;}
   selected=-1;moduleBox.disabled=false;moduleBox.replaceChildren(el('legend','Modules'));
   const sections=document.document.sections.map(s=>({...s,original:{id:s.id,description:s.description,always:s.always}}));
   let preamble=document.document.preamble;
   if(document.document.format==='plain')preamble=document.text??'';
   const list=el('div');list.className='module-list';const fields=el('div');moduleBox.append(list,fields);
   function serialize(){writingSource=true;source.value=preamble+(sections.length&&preamble&&!/[\r\n]$/.test(preamble)?'\n':'')+sections.map(s=>{
     const same=s.original&&s.id===s.original.id&&s.description===s.original.description&&s.always===s.original.always;
     return (same?s.header:moduleHeader(s.header,s))+s.body;
   }).map((part,i)=>i<sections.length-1&&!/[\r\n]$/.test(part)?part+'\n':part).join('');writingSource=false;}
   function choose(index){
     if(bodyEditor){bodyEditor.destroy();editors.splice(editors.indexOf(bodyEditor),1);bodyEditor=undefined;}
     selected=index;for(const b of list.children)b.setAttribute('aria-pressed',String(Number(b.dataset.index)===index));fields.replaceChildren();
     const s=sections[index];if(!s)return;
     const name=input('text',s.id),desc=input('text',s.description),always=check('Always load',s.always);
     fields.append(label('Module name',name),label('Description',desc),always);
     const box=el('div');box.className='settings-editor';fields.append(box);bodyEditor=codeEditor(box,'markdown',s.body,text=>{s.body=text;serialize();});editors.push(bodyEditor);
     name.oninput=()=>{s.id=name.value;serialize();};desc.oninput=()=>{s.description=desc.value;serialize();};always.onchange=()=>{s.always=always.querySelector('input').checked;serialize();};
     actions(fields,button('Move up',()=>move(index,-1)),button('Move down',()=>move(index,1)),button('Remove module',()=>{if(!confirm('Remove this module from SOUL?'))return;sections.splice(index,1);serialize();draw();}));
   }
   function draw(){list.replaceChildren(...sections.map((s,i)=>{const b=button(s.id,()=>choose(i));b.dataset.index=i;return b;}));fields.replaceChildren();if(sections.length)choose(Math.min(Math.max(0,selected),sections.length-1));}
   function move(index,step){const target=index+step;if(target<0||target>=sections.length)return;[sections[index],sections[target]]=[sections[target],sections[index]];selected=target;serialize();draw();}
   actions(moduleBox,button('Add module',()=>{sections.push({id:'new-module',description:'',always:false,body:'\n'});selected=sections.length-1;serialize();draw();}));draw();
 }
 buildModules();
 actions(f,button('Refresh modules from source',async()=>{const result=await api('/api/settings/soul/parse','POST',{text:source.value});document={...document,text:source.value,document:result.document};buildModules();}));
 f.append(hint('All edits are saved to your existing SOUL.md. After editing the full source, save it to refresh the module list.'));saveButton(f,'Save SOUL');
}
function memory(parent){
 const f=form(parent,async()=>{const value=shared();value.songyaRecallEnabled=recall.querySelector('input').checked;value.presence={...value.presence,contextMessages:Number(count.value)};await save({shared:value});});
 const recall=check('Recall relevant memories automatically',state.shared.songyaRecallEnabled!==false),count=number(state.shared.presence?.contextMessages??5);
 f.append(recall,hint('Direct memory tools remain available when automatic recall is off.'),label('Presence entries included in context',count));saveButton(f);
 external(parent,'Open Songya retrieval settings',appURL(state.links?.songya,8664));
}
async function images(parent){
 let characters=[];try{characters=(await api('/api/media/generator/catalog/characters')).items;}catch(e){parent.append(hint(e.message));}
 const f=form(parent,async()=>{const value={personal:{imageWorkbench:{characterId:character.value}}};if(state.user.admin){const s=shared();s.images={...s.images,autoResize:resize.querySelector('input').checked};value.shared=s;}await save(value);});
 const character=select([{value:'',label:'Workbench default'},{value:'none',label:'None'},...characters.filter(c=>c.enabled!==false).map(c=>({value:c.id,label:c.name}))],state.personal.imageWorkbench.characterId);f.append(label('Your default character',character));
 let resize;if(state.user.admin){resize=check('Automatically resize images sent to the model',state.shared.images?.autoResize!==false);f.append(resize,hint('Original files stay intact.'));external(parent,'Open Image Workbench',appURL(state.application.imageWorkbench?.baseUrl,7868));}saveButton(f);
}
function modules(parent){
 const f=form(parent,async()=>{const application=structuredClone(state.application);application.modules??={};for(const [key,row]of entries)application.modules[key]={...application.modules[key],enabled:row.querySelector('input').checked};await save({application});});
 const names={modularSoul:'SOUL',songya:'Memory',presence:'Presence',messageTime:'Message timestamps',imageWorkbench:'Images and video',subconscious:'Subconscious and scheduled tasks',scratchpad:'Scratchpad',notebooks:'Notebooks',sessionArchive:'Chat archive',claraUi:'Pi terminal UI',audio:'Audio (administrator only)'};
 const entries=Object.entries(names).map(([key,name])=>[key,check(name,state.application.modules?.[key]?.enabled===true)]);f.append(...entries.map(([,row])=>row),hint('Disabling a module preserves its data. Third-party extensions stay in native Pi configuration.'));saveButton(f);
}
async function advanced(parent){
 const data=await api('/api/settings/advanced'),picker=select(data.files.map(f=>({value:f.id,label:f.label})),data.files[0]?.id);
 const f=form(parent,async()=>{await api('/api/settings/advanced?id='+encodeURIComponent(picker.value),'PUT',{hash:record.hash,text:source.value});record=await api('/api/settings/advanced?id='+encodeURIComponent(picker.value));state=await api('/api/settings');$('settings-message').textContent='Saved. Changes will apply after current work finishes.';});f.append(label('Configuration',picker));
 const source=editor(f,'json','');let record;
 async function load(){record=await api('/api/settings/advanced?id='+encodeURIComponent(picker.value));source.value=record.text;}
 picker.onchange=()=>load().catch(fail);await load();saveButton(f,'Save JSON');
}
async function subconscious(parent){
 const owner=select(state.users.map(u=>({value:u.id,label:u.label||u.id})),state.user.id),picker=select([],''),f=form(parent,async()=>{
   const name=filename.value;if(!name)throw Error('Choose a task filename.');
   const text=source.value;
   await api('/api/settings/tasks?'+new URLSearchParams({user:owner.value,name}),'PUT',{source:text});$('settings-message').textContent='Task saved.';await list(name);
 });
 f.append(label('Task owner',owner),label('Task',picker));
 const filename=input('text','');filename.placeholder='task-name.ts';filename.required=true;f.append(label('Filename',filename));
 const amount=number(1,0.001),unit=select(['seconds','minutes','hours','days','weeks','months'],'minutes'),type=select(['deterministic','inference'],'inference'),session=select(['fresh','continue'],'fresh');
 const row=el('div');row.className='settings-row';row.append(el('span','Every'),amount,unit);amount.setAttribute('aria-label','Schedule amount');unit.setAttribute('aria-label','Schedule unit');f.append(row,label('Task type',type),label('Inference session',session));
 const startTime=input('time',''),quietWindow=input('text','');quietWindow.placeholder='For example, 30m; leave empty for no quiet requirement';f.append(label('Daily start (optional, replaces interval)',startTime),label('Quiet period (optional)',quietWindow));
 type.onchange=()=>session.disabled=type.value!=='inference';
 let writingHeader=false;
 const source=editor(f,'typescript','',()=>{if(!writingHeader)readHeader();});let tasks=[];
 function readHeader(){
   const header=source.value.match(/^\s*\/\*\*?([\s\S]*?)\*\//)?.[1]??'';
   const fields=Object.fromEntries([...header.matchAll(/^\s*\*?\s*@([a-z_]+)\s+([^\r\n]+)/gm)].map(m=>[m[1],m[2].trim()]));
   const every=fields.every?.match(/^(\d+(?:\.\d+)?)\s*(\w+)$/);
   if(every){let n=Number(every[1]),u=every[2].toLowerCase();if(u==='ms'||u.startsWith('millisecond')){n/=1000;u='seconds';}if(u==='y'||u.startsWith('year')){n*=12;u='months';}amount.value=n;unit.value=u.startsWith('month')?'months':u.startsWith('w')?'weeks':u.startsWith('d')?'days':u.startsWith('h')?'hours':u.startsWith('m')?'minutes':'seconds';}
   type.value=fields.mode??'inference';session.value=fields.session??'fresh';session.disabled=type.value!=='inference';
   startTime.value=fields.start_time??'';quietWindow.value=fields.quiet_window??'';amount.disabled=unit.disabled=!!startTime.value;
 }
 function writeHeader(){
   let text=source.value;if(!/^\s*\/\*\*?/.test(text))text='/**\n */\n'+text;
   text=text.replace(/^(\s*\/\*\*?)([\s\S]*?)(\*\/)/,(_all,open,body,close)=>{
     body=body.replace(/^[ \t]*\*?[ \t]*@(every|start_time|quiet_window|mode|session)[ \t]+[^\r\n]*(?:\r?\n|$)/gm,'');
     const schedule=startTime.value?'@start_time '+startTime.value:'@every '+amount.value+' '+unit.value;
     return open+body.replace(/\s*$/,'\n * '+schedule+(quietWindow.value.trim()?'\n * @quiet_window '+quietWindow.value.trim():'')+'\n * @mode '+type.value+'\n * @session '+session.value+'\n ')+close;
   });
   writingHeader=true;source.value=text;writingHeader=false;session.disabled=type.value!=='inference';amount.disabled=unit.disabled=!!startTime.value;
 }
 for(const control of [amount,unit,type,session,startTime,quietWindow])control.onchange=writeHeader;
 amount.step='any';
 function choose(){const task=tasks.find(t=>t.name===picker.value);if(!task)return;filename.value=task.name;source.value=task.source;readHeader();if(task.error)$('settings-error').textContent=task.error;}
 async function list(name){tasks=(await api('/api/settings/tasks?user='+encodeURIComponent(owner.value))).items;picker.replaceChildren(...tasks.map(t=>{const o=el('option',t.name);o.value=t.name;return o;}));picker.value=name??tasks[0]?.name??'';if(tasks.length)choose();else{filename.value='';source.value='';}}
 picker.onchange=choose;owner.onchange=()=>list().catch(fail);
 actions(f,button('New task',()=>{filename.value='';source.value='/**\n * @every 1 minutes\n * @mode inference\n * @session fresh\n */\nexport default "";\n';type.value='inference';session.value='fresh';amount.value=1;unit.value='minutes';startTime.value='';quietWindow.value='';amount.disabled=unit.disabled=false;type.onchange();filename.focus();}),button('Delete task',async()=>{if(!filename.value||!confirm('Delete '+filename.value+'?'))return;await api('/api/settings/tasks?'+new URLSearchParams({user:owner.value,name:filename.value}),'DELETE');await list();$('settings-message').textContent='Task deleted.';}));
 f.append(hint('The existing shared queue runs one task at a time and gives chats priority. Saving does not execute the code.'));saveButton(f,'Save task');await list();
}
async function tools(parent){
 const owner=select(state.users.map(u=>({value:u.id,label:u.label||u.id})),state.user.id);parent.append(label('User',owner));const panel=el('div');parent.append(panel);
 async function load(){
   panel.replaceChildren(hint('Loading tools…'));const data=await api('/api/settings/tools?user='+encodeURIComponent(owner.value));panel.replaceChildren();
   const s=shared();s.clara??={};s.clara.toolPermissions??={};const policy=s.clara.toolPermissions[owner.value]??={chat:{default:'allow',tools:{}},subconscious:{default:'allow',tools:{}}};
   const f=form(panel,async()=>{const saved=await api('/api/settings/servers?user='+encodeURIComponent(owner.value),'PUT',{mcpServers:data.mcpServers,hash:data.hash});data.hash=saved.hash;await save({shared:s});});
   for(const context of ['chat']){policy[context]??={default:'allow',tools:{}};policy[context].tools??={};const choice=select(['allow','deny'],policy[context].default??'allow');choice.onchange=()=>policy[context].default=choice.value;f.append(label((context==='chat'?'Chat':'Subconscious')+' default for unspecified tools',choice));}
   const table=el('table');table.className='tool-table';const head=el('tr');for(const name of ['Tool','Exposure','Chat'])head.append(el('th',name));table.append(head);
   for(const tool of data.tools){const row=el('tr'),name=el('td');name.append(el('strong',tool.name));const description=hint(tool.description??'');description.classList.add('description');name.append(description);const exposure=el('td');
     const connection=Object.entries(data.mcpServers).find(([server])=>tool.name.startsWith('mcp__'+server.replace(/[^a-zA-Z0-9_]/g,'_')+'__'));
     if(connection){const [server,config]=connection,key=tool.name.slice(('mcp__'+server.replace(/[^a-zA-Z0-9_]/g,'_')+'__').length);config.toolExposure??={};const current=()=>config.toolExposure[key]??tool.exposure;
       const b=button('',()=>{const direct=current()!=='direct';config.toolExposure[key]=direct?'direct':'deferred';b.textContent=direct?'Exposed':'Discoverable';b.setAttribute('aria-checked',String(direct));});b.className='exposure';b.setAttribute('role','switch');b.textContent=current()==='direct'?'Exposed':'Discoverable';b.setAttribute('aria-checked',String(current()==='direct'));exposure.append(b);
     }else exposure.textContent='—';row.append(name,exposure);
     for(const context of ['chat']){const cell=el('td'),choice=select([{value:'',label:'Default'},'allow','deny'],policy[context].tools[tool.name]??'');choice.setAttribute('aria-label',tool.name+' '+context);choice.onchange=()=>{if(choice.value)policy[context].tools[tool.name]=choice.value;else delete policy[context].tools[tool.name];};cell.append(choice);row.append(cell);}table.append(row);
   }f.append(table,hint('Subconscious tools use the execution profile’s Pi configuration.'));saveButton(f,'Save permissions');
   const connections=form(panel,async()=>{let value;try{value=JSON.parse(serverEditor.value);}catch{throw Error('Provide valid MCP JSON.');}const saved=await api('/api/settings/servers?user='+encodeURIComponent(owner.value),'PUT',{mcpServers:value,hash:data.hash});data.hash=saved.hash;$('settings-message').textContent='Connections saved. Changes will apply after current work finishes.';});connections.append(el('h3','MCP connections'),hint('Native Pi MCP connections. Each named entry uses a URL and headers, or a command and arguments.'));const serverEditor=editor(connections,'json',JSON.stringify(data.mcpServers,null,2));saveButton(connections,'Save MCP connections');
 }
 owner.onchange=()=>load().catch(fail);await load();
}
async function audio(parent){
 const data=await api('/api/settings/audio'),settings=data.settings,devices=data.devices;
 if(!data.physicalEnabled)parent.append(hint('Physical audio is disabled in the audio app configuration.'));
 const f=form(parent,async()=>{const next={...settings,inputs:inputDevices.filter(([,n])=>n.checked).map(([id])=>id),outputs:outputDevices.filter(([,n])=>n.checked).map(([id])=>id),speechVolume:Number(speech.value),breathingVolume:Number(breath.value),breathingEnabled:breathing.querySelector('input').checked,defaultBreathing:preset.value,listening:{...settings.listening,enabled:enabled.querySelector('input').checked,paused:paused.querySelector('input').checked,mode:mode.value,phrase:phrase.value,threshold:Number(threshold.value)}};const saved=await api('/api/settings/audio','PUT',{settings:next,autoPlay:autoPlay.querySelector('input').checked});Object.assign(settings,saved.settings);$('settings-message').textContent='Audio settings saved.';state=await api('/api/settings');});
 function deviceFields(title,items,selected){const box=el('fieldset');box.append(el('legend',title));const result=[];for(const d of items){const row=check(d.label??d.name??d.id,selected.includes(d.id));result.push([d.id,row.querySelector('input')]);box.append(row);}f.append(box);return result;}
 const inputDevices=deviceFields('Microphones',devices.inputs??[],settings.inputs??[]),outputDevices=deviceFields('Speakers',devices.outputs??[],settings.outputs??[]);
 f.append(hint('No selected devices uses the system default where supported.'));
 const speech=input('range',settings.speechVolume),breath=input('range',settings.breathingVolume);for(const n of [speech,breath]){n.min=0;n.max=1;n.step=.01;}
 const autoPlay=check('Automatically play generated speech',data.autoPlay!==false),breathing=check('Breathing enabled',settings.breathingEnabled),preset=input('text',settings.defaultBreathing);
 f.append(autoPlay,label('Speech volume',speech),label('Breathing volume',breath),breathing,label('Default breathing preset',preset));
 const enabled=check('Enable listening',settings.listening.enabled),paused=check('Pause listening',settings.listening.paused),mode=select(['wake','always-on'],settings.listening.mode),phrase=input('text',settings.listening.phrase),threshold=input('number',settings.listening.threshold);threshold.min=.1;threshold.max=.9;threshold.step=.05;
 f.append(enabled,paused,label('Listening mode',mode),label('Wake phrase',phrase),label('Wake sensitivity',threshold),hint('Voice input follows the administrator’s currently viewed chat.'));saveButton(f,'Save audio settings');external(parent,'Open sound library editor',data.editorUrl);
}
const renderers={general,model,soul,memory,images,audio,subconscious,tools,modules,advanced};
async function render(){
 const version=++pageVersion;for(const e of editors)e.destroy();editors=[];
 let page=location.pathname.split('/')[2]||'model';if(!pages[page]||!state.user.admin&&!personalPages.has(page)){history.replaceState({},'','/settings/model');page='model';}
 $('page-title').textContent=pages[page];$('settings-error').textContent='';$('settings-content').replaceChildren();$('settings-nav').replaceChildren();
 for(const [key,name]of Object.entries(pages)){if(!state.user.admin&&!personalPages.has(key))continue;const a=el('a',name);a.href='/settings/'+key;if(key===page)a.setAttribute('aria-current','page');a.onclick=event=>{event.preventDefault();history.pushState({},'',a.href);void render();};$('settings-nav').append(a);}
 const content=el('div');$('settings-content').replaceChildren(content);
 try{await renderers[page](content);}catch(e){if(version===pageVersion)fail(e);}
}
window.addEventListener('popstate',()=>void render());
try{state=await api('/api/settings');await render();}catch(e){fail(e);}
