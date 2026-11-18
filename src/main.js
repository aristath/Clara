import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createClara } from './application.js';

const position = process.argv.indexOf('--config');
const configPath = resolve(position >= 0 ? process.argv[position + 1] : 'config.json');
let revision;
try { revision = (await readFile(new URL('../REVISION', import.meta.url), 'utf8')).trim(); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
let app;
async function start(){
  let input={};
  try {input=JSON.parse(await readFile(configPath,'utf8'));}catch(error){if(error.code!=='ENOENT'||position>=0)throw error;}
  const config={host:'127.0.0.1',port:3000,...input,configPath,revision,onReload:async()=>{await app.close();if(!closing)await start();}};
  app=await createClara(config);
  app.server.listen(config.port,config.host,()=>console.log(`Clara: http://${config.host}:${app.server.address().port}`));
}
let closing = false;
await start();
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => {
  if (closing) return;
  closing = true;
  await app.close();
});
