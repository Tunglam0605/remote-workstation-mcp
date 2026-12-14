import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root=await fs.mkdtemp(path.join(os.tmpdir(),'direct-goal-monitor-'));
const runtime=path.resolve(process.argv[2]??process.cwd());
let setup;
try{
  for(const key of Object.keys(process.env))if(/^(RWMCP_|OPENAI_|CODEX_|ANTIGRAVITY_|GOOGLE_|CLOUDFLARED_|MCP_)/i.test(key))delete process.env[key];
  Object.assign(process.env,{LOCALAPPDATA:root,APPDATA:root,XDG_CONFIG_HOME:root});
  const {startSetupServer}=await import(pathToFileURL(path.join(runtime,'dist','setup','setup-server.js')).href);
  setup=await startSetupServer({repoRoot:runtime,port:23982,strictPort:true,openBrowser:false});
  const base=new URL(setup.url).origin;
  const page=await fetch(base+'/direct-goals');assert.equal(page.status,200);
  const html=await page.text(),token=html.match(/<meta name="rwmcp-setup-token" content="([A-Za-z0-9_-]+)">/)?.[1];
  assert.ok(token);assert.match(html,/ChatGPT Direct Goals/);
  assert.equal((await fetch(base+'/api/direct-goals')).status,403);
  assert.equal((await fetch(base+'/api/direct-goals',{headers:{'x-rwmcp-setup-token':'wrong'}})).status,403);
  const response=await fetch(base+'/api/direct-goals',{headers:{'x-rwmcp-setup-token':token}});
  assert.equal(response.status,200);assert.deepEqual((await response.json()).goals,[]);
  const asset=await fetch(base+'/assets/moonlight/direct-goals.js');assert.equal(asset.status,200);assert.match(await asset.text(),/textContent/);
  assert.equal((await fetch(base+'/api/direct-goals',{method:'POST',headers:{'x-rwmcp-setup-token':token}})).status,404);
  console.log(JSON.stringify({ok:true,ownerMonitor:true,readOnly:true,tokenRequired:true,isolatedConfig:true}));
}finally{if(setup)await setup.close();await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:150});}
