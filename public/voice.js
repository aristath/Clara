const random=()=>crypto.randomUUID?.()??Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
const clientId=sessionStorage.getItem('clara-audio-client')??random();sessionStorage.setItem('clara-audio-client',clientId);
let sequence=Number(sessionStorage.getItem('clara-audio-sequence'))||0,lastChat,claim=true,busy=false;
window.addEventListener('focus',()=>{claim=true;void tick();});
document.addEventListener('visibilitychange',()=>{if(!document.hidden){claim=true;void tick();}});
async function tick(){
 if(busy||document.hidden||!document.hasFocus())return;
 const chat=new URL(location.href).searchParams.get('chat');if(!chat)return;
 busy=true;
 try{
  const state=await fetch('/api/audio/state').then(r=>r.ok?r.json():{enabled:false});if(!state.enabled)return;
  if(chat!==lastChat){claim=true;lastChat=chat;}
  sequence++;sessionStorage.setItem('clara-audio-sequence',String(sequence));
  const response=await fetch('/api/audio/focus',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat,clientId,sequence,claim})});
  if(response.ok)claim=false;
 }catch{ /* The next lease renewal reconnects after a temporary outage. */ }
 finally{busy=false;}
}
setInterval(()=>void tick(),5000);void tick();
