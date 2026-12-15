// Local preview only. Verify the exact installed baseline before overlaying changed build modules.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
const [liveArg,targetArg]=process.argv.slice(2);
if(!liveArg||!targetArg)throw new Error('Usage: node scripts/stage-toolchain-preview.mjs <installed-base> <new-target>');
const source=process.cwd(),live=await fs.realpath(liveArg),target=path.resolve(targetArg);
const previousVersion='0.71.2-dev.2026121401',version='0.71.2-dev.2026121501';
const manifest=JSON.parse(await fs.readFile(path.join(live,'package.json'),'utf8'));
assert.equal(manifest.name,'remote-workstation-mcp');assert.equal(manifest.version,previousVersion);
const git=args=>execFileSync('git',args,{cwd:source,encoding:'utf8',maxBuffer:8e6}).trim();
assert.equal(git(['status','--porcelain']),'','Commit source before staging');
for(const parent of [source,live]){
  const relative=path.relative(parent,target);
  assert.ok(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative),'Target must not be inside source or live directory');
}
const sha=b=>createHash('sha256').update(b).digest('hex');
const norm=s=>s.replace(/\r\n/g,'\n').replace(/\/\/# sourceMappingURL=.*$/gm,'').trim();
const modified=['adapters/engineering/firmware','adapters/engineering/platformio','direct-goal-failure'];
const added=['adapters/engineering/build-toolchain'];
const verified={};
for(const name of modified){
  const old=ts.transpileModule(git(['show','e3b18f9:src/'+name+'.ts']),{compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.ESNext,sourceMap:true,esModuleInterop:true}}).outputText;
  const installed=await fs.readFile(path.join(live,'dist',name+'.js'),'utf8');
  assert.equal(norm(old),norm(installed),'Baseline mismatch: '+name);
  verified[name]=sha(installed);
}
for(const name of added){
  try{await fs.access(path.join(live,'dist',name+'.js'));throw new Error('New module already exists: '+name);}
  catch(e){if(e.code!=='ENOENT')throw e;}
}
await fs.mkdir(target);
try{
  for(const dir of ['dist','node_modules','assets','scripts','plugins','.agents','config','docs'])
    await fs.cp(path.join(live,dir),path.join(target,dir),{recursive:true,force:false,errorOnExist:true});
  for(const file of ['README.md','CHANGELOG.md','LICENSE','package-lock.json'])
    await fs.copyFile(path.join(live,file),path.join(target,file));
  for(const name of [...modified,...added]){
    const dest=path.join(target,'dist',name+'.js');
    await fs.copyFile(path.join(source,'dist',name+'.js'),dest);
    await fs.rm(dest+'.map',{force:true});
  }
  const cap=path.join(target,'dist','capabilities.js'),capText=await fs.readFile(cap,'utf8');
  const updated=capText.replace(/^export const SERVER_VERSION = .*;$/m,"export const SERVER_VERSION = '"+version+"';");
  assert.notEqual(updated,capText);
  await fs.writeFile(cap,updated);await fs.rm(cap+'.map',{force:true});
  for(const file of ['docs/MULTI_AGENT.md','scripts/smoke-direct-goal-mcp.mjs','scripts/stage-toolchain-preview.mjs'])
    await fs.copyFile(path.join(source,file),path.join(target,file));
  manifest.version=version;await fs.writeFile(path.join(target,'package.json'),JSON.stringify(manifest,null,2)+'\n');
  const patched={};
  for(const name of [...modified,...added,'capabilities'])patched[name]=sha(await fs.readFile(path.join(target,'dist',name+'.js')));
  const rt=path.join(target,'runtime','openai-tunnel');await fs.mkdir(rt,{recursive:true});
  for(const name of ['tunnel-client.exe','cloudflared.exe','cloudflared-manifest.json','LICENSE','NOTICE','tunnel-client-v0.0.14-windows-amd64-licenses.txt','tunnel-client-v0.0.14-windows-amd64.spdx.json']){
    const from=path.join(live,'runtime','openai-tunnel',name);
    try{await fs.copyFile(from,path.join(rt,name));}catch(e){if(e.code!=='ENOENT'||name==='tunnel-client.exe')throw e;}
  }
  await fs.writeFile(path.join(target,'toolchain-preview-manifest.json'),JSON.stringify({version,previousVersion,sourceCommit:git(['rev-parse','HEAD']),verified,patched,activation:'staged-only'},null,2)+'\n');
  console.log(JSON.stringify({ok:true,version,target,verifiedModules:modified.length,newModules:added.length,sourceCommit:git(['rev-parse','HEAD']),activated:false},null,2));
}catch(e){await fs.rm(target,{recursive:true,force:true,maxRetries:4,retryDelay:100});throw e;}
