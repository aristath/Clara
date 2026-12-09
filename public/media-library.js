import Masonry from 'masonry-layout';
import imagesLoaded from 'imagesloaded';
const $ = id => document.getElementById(id);
let perPage = 60;
let user, rows = [], total = 0, page = 1, current, version = 0, pendingDelete = [], capabilities, referenceRows = [], submitting = false, requestId, loading = false;
const selected = new Map();
const uuid = () => crypto.randomUUID?.() ?? '10000000-1000-4000-8000-100000000000'.replace(/[018]/g,c=>(c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c/4).toString(16));
let regeneration, navigating = false;
const formatSize = bytes => bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes/1024).toFixed(1)} KiB` : `${(bytes/1048576).toFixed(1)} MiB`;
const node = (tag, text, className) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (className) e.className = className; return e; };
async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers:{ 'X-Clara-User':user?.id ?? '', ...options.headers }, signal:AbortSignal.timeout(60000) });
  if (response.status === 401 || response.status === 409 && response.headers.get('X-Clara-Profile-Changed')) { location.reload(); throw Error('Sign in again.'); }
  const value = await response.json();
  if (!response.ok) throw Error(value.error ?? 'Request failed.');
  return value;
}
const send = (path, method, value = {}) => api(path, {method,headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
const error = (id, e) => { $(id).textContent = e.message; };
function action(label, fn, className) { const b = node('button',label,className); b.type='button'; b.onclick=() => Promise.resolve(fn()).catch(e=>error('error',e)); return b; }
function close(id) { $(id).close(); if(id === 'preview') $('preview-content').replaceChildren(); }
for (const button of document.querySelectorAll('[data-close]')) button.onclick=()=>close(button.dataset.close);
$('preview').addEventListener('close',()=>$('preview-content').replaceChildren());
function selection() {
  $('selected').textContent=selected.size ? `${selected.size} selected` : '';
  $('delete-selected').disabled=!selected.size;
  const n=rows.filter(r=>selected.has(r.id)).length;
  $('select-page').checked=!!rows.length && n===rows.length;
  $('select-page').indeterminate=n>0 && n<rows.length;
}
// Layout is masonry-layout's, and imagesLoaded re-lays-out as every image decodes.
// The hand-rolled grid-row spans this replaced measured cards before their media had
// a height, which is where the stacked pages came from.
const grid = $('library-grid'), sizer = grid.querySelector('.grid-sizer');
const masonry = new Masonry(grid, { itemSelector: '.asset-card', columnWidth: '.grid-sizer', percentPosition: true });
// Layout runs once immediately, then again every time a card's images arrive — masonry
// measures what is on screen, and a lazy image has no height until it decodes.
function layout(cards) {
  masonry.reloadItems(); masonry.layout();
  for (const card of cards) imagesLoaded(card, () => masonry.layout());
}
function cardFor(row) {
  const card=node('article',undefined,'asset-card'), preview=action('',()=>openPreview(row.id),'asset-preview'); preview.setAttribute('aria-label','Preview '+row.filename);
  if(row.kind==='image') { const image=node('img'); image.src=row.url; image.alt=row.filename; image.loading='lazy'; preview.append(image); }
  else if(row.kind==='video') { const video=node('video'); video.src=row.url+'#t=0.1'; video.preload='metadata'; video.muted=true; preview.append(video); }
  else preview.append(node('span',row.kind==='audio'?'♫':'File'));
  const bottom=node('div',undefined,'asset-bottom'), label=node('label',undefined,'asset-select'), check=node('input'); check.type='checkbox'; check.checked=selected.has(row.id); check.setAttribute('aria-label','Select '+row.filename);
  check.onchange=()=>{ if(check.checked) selected.set(row.id,row); else selected.delete(row.id); selection(); };
  label.append(check,node('span',formatSize(row.sizeBytes))); bottom.append(label, action('⋮',()=>openPreview(row.id)));
  card.append(preview,node('p',row.filename,'asset-name'),node('p',`${row.source==='generated'?'Tool output':'Uploaded'} · ${new Date(row.createdAt).toLocaleDateString()}`,'asset-info'),bottom);
  return card;
}
function render({ append = false } = {}) {
  // The sizer is what masonry measures a column from, so a reset keeps it.
  if(!append) grid.replaceChildren(sizer);
  const added = rows.slice(grid.querySelectorAll('.asset-card').length).map(row => cardFor(row));
  grid.append(...added);
  layout(added);
  $('count').textContent=`${total} ${total===1?'file':'files'} · ${formatSize(window.librarySize ?? 0)}`;
  $('empty').hidden=!!rows.length; $('page').textContent=total>rows.length?`${rows.length} of ${total} loaded · scroll for more`:`${rows.length} ${rows.length===1?'file':'files'} loaded`; selection();
}
// Endless: the strip under the grid is the sentinel, and reaching it loads the next page
// and appends it, so the list grows downward instead of being replaced.
const more=$('more');
new IntersectionObserver(entries=>{ if(entries.some(entry=>entry.isIntersecting))void load(true); },{rootMargin:'600px'}).observe(more);
async function load(append=false) {
  if(loading||(append&&page*perPage>=total))return;
  loading=true; const v=++version; $('library-grid').setAttribute('aria-busy','true');
  const query=new URLSearchParams({search:$('search').value,kind:$('kind').value,source:$('source').value,offset:String(append?page*perPage:0)});
  try {
    const result=await api('/api/media?'+query); if(v!==version)return;
    total=result.total;window.librarySize=result.sizeBytes; if(result.limit)perPage=result.limit;
    rows=append?[...rows,...result.items]:result.items; page=append?page+1:1;
    $('error').textContent=result.warnings?.join('\n') ?? ''; render({append});
  } catch(e){if(v===version)error('error',e);} finally{loading=false;if(v===version){$('library-grid').setAttribute('aria-busy','false');await armSentinel();}}
// A page is only opened when what is already loaded has its true height: before the last media
// resolves the feed is short enough to put the sentinel on screen and would keep eating pages.
async function armSentinel(){const last=grid.lastElementChild;
  if(last)await new Promise(resolve=>{imagesLoaded(last,resolve);setTimeout(resolve,3000);});
  more.hidden=page*perPage>=total;}
}
// Deleting or editing acts on a row that is already on screen, so the loaded depth stays.
async function reloadLoaded(){const pages=page;await load();for(let i=1;i<pages;i++)await load(true);}
let searchTimer;
$('search').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(filters,250);};
function filters(){selected.clear();void load();}
$('kind').onchange=filters;$('source').onchange=filters;
$('refresh').onclick=()=>{void load();void jobs();};
document.querySelector('.library-menu').addEventListener('click',event=>{if(event.target.closest('button'))event.currentTarget.open=false;});
$('select-page').onchange=()=>{for(const row of rows){if($('select-page').checked)selected.set(row.id,row);else selected.delete(row.id);}render();};
async function openPreview(id){
  $('preview-error').textContent=''; const row=await api('/api/media/'+id);
  const content=$('preview-content');content.replaceChildren();
  if(['image','video','audio'].includes(row.kind)){
    const media=node(row.kind==='image'?'img':row.kind);media.src=row.url;
    if(row.kind==='image')media.alt=row.filename;else{media.controls=true;media.preload='metadata';if(row.kind==='video')media.loop=true;}content.append(media);
  } else if(/^(text\/|application\/(json|xml))/.test(row.mimeType)) {
    const response=await fetch(row.url+'&text=1',{headers:{'X-Clara-User':user.id}});if(!response.ok)throw Error('Could not preview this file.');
    content.append(node('pre',await response.text()));if(row.sizeBytes>65536)content.append(node('p','Showing the first 64 KiB. Download to read the complete file.','muted'));
  } else content.append(node('p','Download this file to open it.'));
  current=row;$('preview-title').textContent=row.filename;
  $('preview-description').textContent=row.description;$('preview-tags').textContent=[...row.people,...row.tags].join(' · ');
  $('request-details').hidden=!row.request;$('request-details').open=false;$('request-json').textContent=row.request?JSON.stringify(row.request,null,2):'';
  $('download').href=row.url+'&download=1';$('download').download=row.filename;
  $('regenerate').hidden=!row.canRegenerate;$('animate').hidden=row.kind!=='image';
  const index=rows.findIndex(r=>r.id===id);$('preview-prev').disabled=index<=0;$('preview-next').disabled=index<0||index+1>=rows.length&&page*perPage>=total;
  if(!$('preview').open)$('preview').showModal();
}
async function navigate(direction){
  if(navigating)return;navigating=true;
  try{
  let index=rows.findIndex(r=>r.id===current.id)+direction;
  // Walking past the end pulls the next page in, then lands on the same neighbour.
  if(index>=rows.length&&page*perPage<total){await load(true);index=rows.findIndex(r=>r.id===current.id)+direction;}
  if(rows[index])await openPreview(rows[index].id);
  }finally{navigating=false;}
}
$('preview-prev').onclick=()=>navigate(-1).catch(e=>error('preview-error',e));$('preview-next').onclick=()=>navigate(1).catch(e=>error('preview-error',e));
$('preview').addEventListener('keydown',event=>{
  if(event.defaultPrevented||event.altKey||event.ctrlKey||event.metaKey||event.target.isContentEditable||event.target.closest('input,textarea,select')||[...document.querySelectorAll('dialog[open]')].some(dialog=>dialog!==$('preview')))return;
  if(event.key==='ArrowLeft'||event.key==='ArrowRight'){
    event.preventDefault();const button=$(event.key==='ArrowLeft'?'preview-prev':'preview-next');if(!button.disabled)button.click();
  }else if(event.key===' '){
    const video=$('preview-content').querySelector('video');if(!video)return;
    event.preventDefault();if(event.repeat)return;
    if(video.paused)void video.play().catch(e=>{if(video.isConnected)error('preview-error',e);});else video.pause();
  }
});
$('copy-link').onclick=async()=>{try{const link=new URL(current.url,location.href).href;if(navigator.clipboard)await navigator.clipboard.writeText(link);else{const field=node('textarea');field.value=link;$('preview').append(field);field.select();const copied=document.execCommand('copy');field.remove();if(!copied)throw Error('Could not copy this link.');}$('preview-error').textContent='Link copied.';}catch(e){error('preview-error',e);}};
$('edit').onclick=()=>{
  for(const field of ['filename','description','people','tags'])$('edit-form').elements[field].value=Array.isArray(current[field])?current[field].join(', '):current[field];
  $('edit-error').textContent='';$('edit-dialog').showModal();
};
$('edit-form').onsubmit=async event=>{
  event.preventDefault();const button=event.submitter;button.disabled=true;
  try{const form=$('edit-form').elements;const value={filename:form.filename.value,description:form.description.value,people:form.people.value.split(','),tags:form.tags.value.split(',')};
    await send('/api/media/'+current.id,'PATCH',value);close('edit-dialog');await openPreview(current.id);await reloadLoaded();
  }catch(e){error('edit-error',e);}finally{button.disabled=false;}
};
function confirmDelete(targets){pendingDelete=targets;$('delete-targets').replaceChildren(...targets.map(r=>node('li',r.filename)));$('delete-error').textContent='';$('delete-dialog').showModal();}
$('delete').onclick=()=>confirmDelete([current]);$('delete-selected').onclick=()=>confirmDelete([...selected.values()]);
$('confirm-delete').onclick=async()=>{
  const button=$('confirm-delete');button.disabled=true;const failed=[];let count=0;
  for(const row of pendingDelete)try{await send('/api/media/'+row.id,'DELETE');selected.delete(row.id);count++;if(current?.id===row.id)close('preview');}catch(e){failed.push({row,error:e.message});}
  await reloadLoaded();button.disabled=false;$('notice').textContent=`Deleted ${count} ${count===1?'file':'files'}.`;
  if(failed.length){pendingDelete=failed.map(f=>f.row);$('delete-targets').replaceChildren(...pendingDelete.map(r=>node('li',r.filename)));$('delete-error').textContent=failed.map(f=>`${f.row.filename}: ${f.error}`).join('\n');}else close('delete-dialog');
};
$('upload').onclick=()=>$('file-picker').click();
$('file-picker').onchange=async()=>{
  const files=[...$('file-picker').files];$('file-picker').value='';const failed=[];
  for(let i=0;i<files.length;i++){const file=files[i];$('upload-progress').textContent=`Uploading ${i+1} of ${files.length}: ${file.name}`;
    try{await new Promise((resolve,reject)=>{const xhr=new XMLHttpRequest();xhr.open('POST','/api/media/upload?name='+encodeURIComponent(file.name));xhr.setRequestHeader('X-Clara-User',user.id);xhr.upload.onprogress=e=>{if(e.lengthComputable)$('upload-progress').textContent=`Uploading ${i+1} of ${files.length}: ${file.name} (${Math.round(e.loaded/e.total*100)}%)`;};xhr.onload=()=>{if(xhr.status>=200&&xhr.status<300)resolve();else{let message='Upload failed.';try{message=JSON.parse(xhr.responseText).error??message;}catch{}reject(Error(message));}};xhr.onerror=()=>reject(Error('Connection lost'));xhr.send(file);});}catch(e){failed.push(`${file.name}: ${e.message}`);}}
  $('upload-progress').textContent='';$('notice').textContent=`Uploaded ${files.length-failed.length} files.`;await load();if(failed.length)$('error').textContent=failed.join('\n');
};
let jobSignature;
async function jobs(){
  if(document.hidden||!user)return;
  try{const result=await api('/api/media/generator/jobs');const previous=window.mediaJobs??new Map();for(const job of result.items){if(previous.has(job.id)&&previous.get(job.id)!==job.status&&['failed','cancelled','succeeded'].includes(job.status))$('notice').textContent=job.status==='failed'?`Creation failed: ${job.error||job.message}`:job.status==='succeeded'?'Media created.':'Creation cancelled.';}window.mediaJobs=new Map(result.items.map(j=>[j.id,j.status]));const active=result.items.filter(j=>!['succeeded','failed','cancelled','rejected','deleted'].includes(j.status));
    const signature=JSON.stringify(result.items.map(j=>[j.id,j.status]));if(jobSignature!==undefined&&signature!==jobSignature)await reloadLoaded();jobSignature=signature;
    $('jobs').replaceChildren();$('creations').hidden=!active.length;
    for(const job of active){const line=node('div',undefined,'job');line.append(node('span',`${job.label||job.promptPreview||job.id}: ${job.message||job.status} (${Math.round(job.progress*100)}%)`),action('Cancel',async()=>{await send('/api/media/generator/jobs/'+job.id+'/cancel','POST');await jobs();}));$('jobs').append(line);}
  }catch(e){if($('create-dialog').open)error('create-error',e);}
}
$('regenerate').onclick=async()=>{
  $('regenerate').disabled=true;
  try{if(regeneration?.id!==current.id)regeneration={id:current.id,requestId:uuid()};await send('/api/media/'+current.id+'/regenerate','POST',{requestId:regeneration.requestId});regeneration=undefined;$('preview-error').textContent='Regeneration queued.';await jobs();}catch(e){error('preview-error',e);}finally{$('regenerate').disabled=false;}
};
function option(value,text){const el=node('option',text);el.value=value;return el;}
function model(){return capabilities?.models.find(m=>m.id===$('model').value);}
function choices(container,items,defaults=[],prefix='preset'){
  container.replaceChildren();
  for(const item of items){const row=node('div',undefined,'choice'),check=node('input');check.type='checkbox';check.value=item.id;check.dataset.choice=prefix;check.id=`${prefix}-${item.id}`;
    const chosen=defaults?.find(x=>x.id===item.id);check.checked=!!chosen;const label=node('label',item.name);label.htmlFor=check.id;label.title=item.description??'';
    const strength=node('input');strength.type='number';strength.step='.05';strength.min='0';strength.value=chosen?.strength??item.strength??1;strength.setAttribute('aria-label',item.name+' strength');strength.disabled=!check.checked;check.onchange=()=>strength.disabled=!check.checked;
    row.append(check,label,strength);container.append(row);
  }
}
function modelChanged(){
  const m=model();if(!m)return;$('generation-fields').replaceChildren();
  $('character-label').hidden=m.mediaType==='video';$('references').hidden=!m.references?.images;$('end-reference-label').hidden=m.mediaType!=='video';$('references').open=m.mediaType==='video';
  choices($('preset-fields'),m.presets??[],m.defaultPresets??[]);
  for(const field of m.fields){
    if(field.key==='presets')continue;
    if(field.key==='adapters'){const section=node('details');section.append(node('summary','Additional adapters'));const container=node('div');choices(container,field.choices??[],[],'adapter');section.append(container);$('generation-fields').append(section);continue;}
    const label=node('label',field.label),input=node(field.options?.length?'select':'input');input.dataset.field=field.key;
    if(field.options?.length){input.append(option('','Configured default'),...field.options.map(v=>option(v,v)));}
    else{input.type=field.type==='boolean'?'checkbox':['number','integer'].includes(field.type)?'number':'text';if(field.min!==undefined)input.min=field.min;if(field.max!==undefined)input.max=field.max;input.step=field.step??(field.type==='integer'?1:'any');input.placeholder=m.defaults?.[field.key]??'Configured default';}
    label.append(input);$('generation-fields').append(label);
  }
}
function typeChanged(){const models=capabilities.models.filter(m=>m.mediaType===$('create-kind').value);$('model').replaceChildren(...models.map(m=>option(m.id,m.name+(m.available?'':' (unavailable)'))));if(models.some(m=>m.id===capabilities.defaultModel))$('model').value=capabilities.defaultModel;modelChanged();}
async function create(reference){
  $('create-error').textContent='';$('create-dialog').showModal();$('submit-creation').disabled=true;
  try{
    const [caps,characters,images]=await Promise.all([api('/api/media/generator/capabilities'),api('/api/media/generator/catalog/characters'),api('/api/media?kind=image')]);capabilities=caps;referenceRows=images.items;
    if(reference&&!referenceRows.some(r=>r.id===reference.id))referenceRows.unshift(reference);
    $('character').replaceChildren(option('','Configured default'),option('none','None'),...characters.items.filter(c=>c.enabled!==false).map(c=>option(c.id,c.name)));
    for(const id of ['start-reference','end-reference'])$(id).replaceChildren(option('','None'),...referenceRows.map(r=>option(r.id,r.filename)));
    if(reference)$('create-kind').value='video';typeChanged();if(reference)$('start-reference').value=reference.id;
    $('submit-creation').disabled=!model();
  }catch(e){error('create-error',e);}
}
$('create').onclick=()=>{requestId=undefined;void create();};$('animate').onclick=()=>{requestId=undefined;void create(current);};$('create-kind').onchange=typeChanged;$('model').onchange=modelChanged;
function selectedChoices(prefix){return [...document.querySelectorAll(`[data-choice="${prefix}"]:checked`)].map(check=>({id:check.value,strength:Number(check.parentElement.querySelector('input[type=number]').value)}));}
$('create-form').addEventListener('input',()=>{if(!submitting)requestId=undefined;});
$('create-form').onsubmit=async event=>{
  event.preventDefault();if(submitting)return;submitting=true;$('submit-creation').disabled=true;
  try{
    requestId??=uuid();const m=model(),settings={},request={requestId,mediaType:m.mediaType,modelId:m.id,prompt:$('prompt').value};
    for(const input of document.querySelectorAll('[data-field]'))if(input.type==='checkbox' ? input.checked : input.value!=='')settings[input.dataset.field]=input.type==='checkbox'?true:input.type==='number'?Number(input.value):input.value;
    if(settings.orientation){request.orientation=settings.orientation;delete settings.orientation;}
    request.settings=settings;request.presets=selectedChoices('preset');const adapters=selectedChoices('adapter');if(adapters.length)request.adapters=adapters;
    if(m.mediaType==='image'&&$('character').value)request.characterId=$('character').value;
    if(m.references?.images){
      const start=$('start-reference').value,end=m.mediaType==='video'?$('end-reference').value:'';
      request.references=[];
      if(start){const result=await send('/api/media/'+start+'/reference','POST');request.references=[result.id];}
      if(end){const result=await send('/api/media/'+end+'/reference','POST');request.endFrame=result.id;}
    }
    await send('/api/media/generator/jobs','POST',request);requestId=undefined;close('create-dialog');$('notice').textContent='Creation queued. You can keep browsing.';await jobs();
  }catch(e){error('create-error',e);}finally{submitting=false;$('submit-creation').disabled=false;}
};
async function init(){try{const auth=await api('/api/auth/status');if(!auth.user){location.replace('/login');return;}user=auth.user;await load();void jobs();setInterval(()=>void jobs(),4000);document.addEventListener('visibilitychange',()=>{if(!document.hidden){void reloadLoaded();void jobs();}});}catch(e){error('error',e);}}
void init();
