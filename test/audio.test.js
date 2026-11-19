import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { audioExtension } from '../src/audio.js';

test('speech uses native voice profiles, retains output, obeys autoplay and never replays an accepted job',async t=>{
  const jobs=new Map(),submitted=[];
  const server=createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer fixture-token');
    let value;
    if(req.method==='POST'){
      let raw='';for await(const chunk of req)raw+=chunk;
      const request=JSON.parse(raw);submitted.push(request);
      value={id:request.id,operation:request.operation,status:request.args.input?.input==='uncertain'?'uncertain':'succeeded',...(request.operation==='speech/generate'?{output:{path:'/fixture/audio.wav'}}:{})};
      jobs.set(request.id,value);
    }else value=jobs.get(req.url.split('/').at(-1));
    res.writeHead(value?200:404,{'Content-Type':'application/json'});res.end(JSON.stringify(value??{error:'Not found'}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(resolve=>server.close(resolve)));
  const config={baseUrl:'http://127.0.0.1:'+server.address().port,token:'fixture-token',autoPlay:false},tools=new Map();
  audioExtension({getSettings:()=>({claraAudio:config}),registerTool:tool=>tools.set(tool.name,tool)});
  const speech=tools.get('generate_speech');
  const call=(id,text)=>speech.execute(id,{text,voice:'fixture-voice',instructions:'Warmly'},new AbortController().signal);
  const first=await call('same-invocation','hello');await call('same-invocation','hello');
  assert.equal(submitted.length,1);assert.equal(first.details.audio_path,'/fixture/audio.wav');assert.equal(first.details.autoplay,false);
  assert.deepEqual(submitted[0].args,{input:{input:'hello',instructions:'Warmly'},voice:'fixture-voice'});
  config.autoPlay=true;const played=await call('play-invocation','hello');
  assert.equal(played.details.autoplay,true);assert.equal(played.details.media_type,'audio');assert.match(played.details.audio_url,/^\/api\/audio\/output\//);
  assert.equal(submitted.every(job=>job.operation==='speech/generate'),true,'Browser speech must not also play on the host');
  assert.equal(JSON.parse((await call('uncertain-invocation','uncertain')).content[0].text).status,'uncertain');
});
