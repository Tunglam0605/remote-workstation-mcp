// Local preview only. Preserve current package and runtime-owned configuration.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const [baseArg,liveArg,targetArg]=process.argv.slice(2);
if(!baseArg||!liveArg||!targetArg)throw new Error('Usage: stage-direct-goal-preview <built-source-baseline> <installed-base> <new-target>');
const source=process.cwd(),base=await fs.realpath(baseArg),live=await fs.realpath(liveArg),target=path.resolve(targetArg);
const previousVersion='0.71.2-dev.20261214',version='0.71.2-dev.2026121401';
const manifest=JSON.parse(await fs.readFile(path.join(live,'package.json'),'utf8'));
assert.equal(manifest.name,'remote-workstation-mcp');assert.equal(manifest.version,previousVersion);
const git=(cwd,args)=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
assert.equal(git(base,['rev-parse','HEAD']),'661fece8b016e0b33a19627e554771f7ecc1eff0');
assert.equal(git(source,['status','--porcelain']),'','Commit source before staging');
assert.notEqual(target,source);
for(const parent of [base,live,source]){
  const relative=path.relative(parent,target);
  assert.ok(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative),'Target must not be inside a source or live directory');
}
const sha=b=>createHash('sha256').update(b).digest('hex');
const normal=s=>s.replace(/\r\n/g,'\n');
const cap=s=>normal(s).replace(/^export const SERVER_VERSION = .*;$/m,'');
const modified=['context','tools/core-tools','security/request-principal','setup/setup-server','capabilities'];
const added=['direct-goal-controller','direct-goal-store','direct-goal-failure','direct-goal-owner-summary','tools/direct-goal-tools'];
const verified={};
for(const name of modified){
  const a=await fs.readFile(path.join(base,'dist',name+'.js'),'utf8'),b=await fs.readFile(path.join(live,'dist',name+'.js'),'utf8');
  assert.equal(name==='capabilities'?cap(a):normal(a),name==='capabilities'?cap(b):normal(b),'Baseline mismatch: '+name);
  verified[name]=sha(b);
}
const assets=['assets/moonlight/index.html','plugins/remote-workstation/skills/workstation-operator/SKILL.md'];
for(const file of assets){
  const a=await fs.readFile(path.join(base,file)),b=await fs.readFile(path.join(live,file));
  assert.equal(sha(a),sha(b),'Asset baseline mismatch: '+file);
}
for(const name of added){
  try{await fs.access(path.join(live,'dist',name+'.js'));throw new Error('New module already exists: '+name);}
  catch(e){if(e.code!=='ENOENT')throw e;}
}
const oldInstruction='For explicit autonomous Goal prompts, create an owner-scoped Work Session and approved task graph, then call work_goal_start. Use work_goal_status, work_goal_pause and work_goal_resume; never expand approved scope or reset budgets implicitly.';
const newServer=await fs.readFile(path.join(source,'dist/server.js'),'utf8');
const nextLine=newServer.split(/\r?\n/).find(l=>l.includes('For explicit ChatGPT Direct Goal prompts'));
assert.ok(nextLine);
const liveServer=await fs.readFile(path.join(live,'dist/server.js'),'utf8');
assert.equal(liveServer.split(oldInstruction).length,2);
await fs.mkdir(target);
try{
  for(const dir of ['dist','node_modules','assets','scripts','plugins','.agents','config','docs'])
    await fs.cp(path.join(live,dir),path.join(target,dir),{recursive:true,force:false,errorOnExist:true});
  for(const file of ['README.md','CHANGELOG.md','LICENSE','package-lock.json'])
    await fs.copyFile(path.join(live,file),path.join(target,file));
  for(const name of [...modified,...added]){
    let js=await fs.readFile(path.join(source,'dist',name+'.js'),'utf8');
    if(name==='capabilities')js=js.replace(/^export const SERVER_VERSION = .*;$/m,"export const SERVER_VERSION = '"+version+"';");
    const dest=path.join(target,'dist',name+'.js');
    await fs.writeFile(dest,js);await fs.rm(dest+'.map',{force:true});
  }
  const patchedServer=liveServer.replace(oldInstruction,nextLine.trim().slice(1,-2));
  await fs.writeFile(path.join(target,'dist/server.js'),patchedServer);await fs.rm(path.join(target,'dist/server.js.map'),{force:true});
  for(const file of [...assets,'assets/moonlight/direct-goals.html','assets/moonlight/direct-goals.js','docs/direct-goal.md','scripts/smoke-direct-goal-mcp.mjs','scripts/smoke-direct-goal-monitor.mjs','scripts/stage-direct-goal-preview.mjs'])
    await fs.copyFile(path.join(source,file),path.join(target,file));
  manifest.version=version;await fs.writeFile(path.join(target,'package.json'),JSON.stringify(manifest,null,2)+'\n');
  const patched={};
  for(const name of [...modified,...added,'server'])patched[name]=sha(await fs.readFile(path.join(target,'dist',name+'.js')));
  const rt=path.join(target,'runtime','openai-tunnel');await fs.mkdir(rt,{recursive:true});
  for(const name of ['tunnel-client.exe','cloudflared.exe','cloudflared-manifest.json','LICENSE','NOTICE','tunnel-client-v0.0.14-windows-amd64-licenses.txt','tunnel-client-v0.0.14-windows-amd64.spdx.json']){
    const from=path.join(live,'runtime','openai-tunnel',name);
    try{await fs.copyFile(from,path.join(rt,name));}catch(e){if(e.code!=='ENOENT'||name==='tunnel-client.exe')throw e;}
  }
  await fs.writeFile(path.join(target,'direct-goal-preview-manifest.json'),JSON.stringify({version,previousVersion,sourceCommit:git(source,['rev-parse','HEAD']),verified,patched,activation:'staged-only'},null,2)+'\n');
  console.log(JSON.stringify({ok:true,version,target,verifiedModules:modified.length,newModules:added.length,sourceCommit:git(source,['rev-parse','HEAD']),activated:false},null,2));
}catch(e){await fs.rm(target,{recursive:true,force:true,maxRetries:4,retryDelay:100});throw e;}
