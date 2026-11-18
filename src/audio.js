import { createHash } from 'node:crypto';
import { Type } from 'typebox';
import { problem } from './accounts.js';

export async function audioRequest(config,path,method='GET',value){
  if(!config?.baseUrl||!config?.token)throw problem(503,'Configure the audio app in shared Pi settings under claraAudio.');
  const r=await fetch(config.baseUrl.replace(/\/+$/,'')+'/api/'+path,{method,headers:{Authorization:'Bearer '+config.token,...(value!==undefined?{'Content-Type':'application/json'}:{})},body:value===undefined?undefined:JSON.stringify(value),signal:AbortSignal.timeout(15000),redirect:'error'});
  const data=await r.json();if(!r.ok)throw problem(r.status,data.error??'The audio app could not complete this request.');return data;
}
const result=job=>({job_id:job.id,status:job.status,...(job.error?{error:job.error}:{}),...(job.output?{audio_path:job.output.path,audio_url:'/api/audio/output/'+job.id}:{})});
async function audioJob(config,id,operation,args,signal,update){
  let job;
  try{job=await audioRequest(config,'jobs/'+id);}catch(e){if(e.status!==404)throw e;job=await audioRequest(config,'jobs','POST',{id,operation,args});}
  while(!['succeeded','failed','cancelled','uncertain'].includes(job.status)){
    if(signal?.aborted){await audioRequest(config,'jobs/'+id+'/cancel','POST',{});return {...job,status:'cancellation_requested'};}
    update?.({content:[{type:'text',text:JSON.stringify(result(job))}]});
    await new Promise(resolve=>setTimeout(resolve,300));job=await audioRequest(config,'jobs/'+id);
  }
  return job;
}
export function audioExtension(pi){
  const register=(name,description,parameters,operation)=>pi.registerTool({name,label:name,description,parameters,async execute(callId,args,signal,onUpdate){
    const config=pi.getSettings().claraAudio;
    const id=createHash('sha256').update(callId).digest('hex');
    try{
      let job;
      if(name==='audio_job'){
        job=await audioRequest(config,'jobs/'+encodeURIComponent(args.job_id)+(args.cancel?'/cancel':''),args.cancel?'POST':'GET',args.cancel?{}:undefined);
      }else if(name==='sound_catalog'){
        const catalog=await audioRequest(config,'sounds');return {content:[{type:'text',text:JSON.stringify(catalog)}]};
      }else if(name==='stop_sfx'){
        const value=await audioRequest(config,'sounds/stop','POST',{});return {content:[{type:'text',text:JSON.stringify(value)}]};
      }else{
        const input=name==='generate_speech'?{input:{input:args.text,...(args.instructions?{instructions:args.instructions}:{})},...(args.voice?{voice:args.voice}:{})}:args;
        job=await audioJob(config,id,operation,input,signal,onUpdate);
        if(name==='generate_speech'&&job.status==='succeeded'&&config.autoPlay!==false&&job.output){
          const playback=await audioJob(config,id+'-play','playback',{path:job.output.path},signal,onUpdate);
          return {content:[{type:'text',text:JSON.stringify({...result(job),playback:playback.status})}],isError:playback.status==='failed'};
        }
      }
      return {content:[{type:'text',text:JSON.stringify(result(job))}],isError:job.status==='failed'};
    }catch(e){return {content:[{type:'text',text:JSON.stringify({job_id:args.job_id??id,error:e.message})}],isError:true};}
  }});
  register('generate_speech','Generate spoken audio from text. Use instructions for delivery. The administrator’s autoplay setting controls physical playback. Returns its retained job ID and original audio path. Inspect accepted work with audio_job; do not repeat it to poll.',Type.Object({text:Type.String(),instructions:Type.Optional(Type.String()),voice:Type.Optional(Type.String())}),'speech/generate');
  register('audio_job','Inspect an accepted audio job or request its cancellation.',Type.Object({job_id:Type.String(),cancel:Type.Optional(Type.Boolean())}));
  register('play_sfx','Play a sound preset or sequence through the audio app. Use sound_catalog for exact names. Optional duration, for example 20s, controls a temporary loop.',Type.Object({sequence:Type.String(),duration:Type.Optional(Type.String())}),'sounds/play');
  register('sound_catalog','Read available sound presets and recordings from the existing audio app.',Type.Object({}));
  register('stop_sfx','Stop the current sound performance. The audio app restores its configured default breathing.',Type.Object({}));
}
