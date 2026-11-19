import { problem } from './accounts.js';

export async function audioRequest(config,path,method='GET',value){
  if(!config?.baseUrl||!config?.token)throw problem(503,'Configure the audio app in shared Pi settings under claraAudio.');
  const r=await fetch(config.baseUrl.replace(/\/+$/,'')+'/api/'+path,{method,headers:{Authorization:'Bearer '+config.token,...(value!==undefined?{'Content-Type':'application/json'}:{})},body:value===undefined?undefined:JSON.stringify(value),signal:AbortSignal.timeout(15000),redirect:'error'});
  const data=await r.json();if(!r.ok)throw problem(r.status,data.error??'The audio app could not complete this request.');return data;
}
