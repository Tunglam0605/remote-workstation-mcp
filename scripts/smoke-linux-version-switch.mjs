#!/usr/bin/env node
// Disposable Linux runtime rehearsal. Never invokes systemd, a tunnel or live pointers.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {withLifecycleLock,readSlot,switchRuntime,waitForVersion,verifyInstalledCli} from './lib/linux-lifecycle.mjs';

if(process.platform!=='linux'||process.argv.length!==4)
  throw new Error('Usage on Linux: node scripts/smoke-linux-version-switch.mjs <baseline-slot> <candidate-slot>');
const inputs=await Promise.all(process.argv.slice(2).map(p=>fs.realpath(p)));
const versions=await Promise.all(inputs.map(async p=>{
  const pkg=JSON.parse(await fs.readFile(path.join(p,'package.json'),'utf8'));
  assert.equal(pkg.name,'remote-workstation-mcp');
  assert.match(pkg.version,/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/);
  await verifyInstalledCli(p,pkg.version);
  return pkg.version;
}));
assert.notEqual(versions[0],versions[1]);
const root=await fs.mkdtemp(path.join(os.tmpdir(),'rwmcp-version-switch-'));
const dataHome=path.join(root,'data'),configHome=path.join(root,'config','remote-workstation-mcp');
let child,childExit,log='',clean=true;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function stop(){
  if(!child)return;
  const owned=child,closed=childExit;
  if(owned.exitCode===null&&owned.signalCode===null)owned.kill('SIGTERM');
  if(!await Promise.race([closed.then(()=>true),delay(3000).then(()=>false)])){
    owned.kill('SIGKILL');
    if(!await Promise.race([closed.then(()=>true),delay(3000).then(()=>false)])){
      clean=false;throw new Error('Disposable child termination unverified: '+root);
    }
  }
  child=undefined;
}
try{
  const slots=[];
  for(let i=0;i<inputs.length;i++){
    const slot=path.join(dataHome,'versions',versions[i]);
    await fs.mkdir(slot,{recursive:true,mode:0o700});
    // Only package files; never copy live runtime state or owner credentials.
    for(const file of ['package.json','dist','node_modules','assets','scripts','plugins']){
      const source=path.join(inputs[i],file);
      await fs.cp(source,path.join(slot,file),{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});
    }
    await verifyInstalledCli(slot,versions[i]);
    slots.push(slot);
  }
  await fs.mkdir(configHome,{recursive:true,mode:0o700});
  const workspace=path.join(root,'workspace'),home=path.join(root,'home');
  await fs.mkdir(workspace);await fs.mkdir(home);
  const policy=path.join(configHome,'policy.yaml'),hosts=path.join(configHome,'hosts.yaml');
  await fs.writeFile(policy,[
    'version: 1','mode: workspace','workspaces:','  - id: smoke','    root: '+workspace,'    readOnly: true',
    'filesystem:','  maxReadBytes: 1048576','  maxWriteBytes: 1048576',
    'search:','  maxResults: 20','  maxFiles: 100','  maxFileBytes: 1048576',
    'process:','  allowExecutables: [node]','  inheritEnv: [PATH, HOME, LANG]','  maxOutputBytes: 65536','  maxRuntimeMs: 30000',
    'tasks: {}','fullControl:','  allowRawShell: false','  allowHostFilesystem: false','privileged:','  allowSudo: false','  maxRuntimeMs: 30000',''
  ].join('\n'),{mode:0o600});
  await fs.writeFile(hosts,'version: 1\nhosts: []\n',{mode:0o600});
  const listener=createServer();
  await new Promise((resolve,reject)=>listener.once('error',reject).listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;
  await new Promise(resolve=>listener.close(resolve));
  const env={PATH:process.env.PATH??'',HOME:home,XDG_CONFIG_HOME:path.dirname(configHome),
    XDG_DATA_HOME:path.join(root,'xdg-data'),XDG_STATE_HOME:path.join(root,'xdg-state'),TMPDIR:root,
    LANG:'C.UTF-8',RWMCP_POLICY:policy,RWMCP_HOSTS:hosts,RWMCP_LEASE:path.join(root,'lease.json'),
    RWMCP_AUDIT:path.join(root,'audit.jsonl'),RWMCP_PORT:String(port),RWMCP_CLIENT_ID:'version-switch-smoke',RWMCP_CLIENT_TYPE:'ci-smoke'};
  await fs.symlink(slots[0],path.join(dataHome,'current'));
  let injectFailure=false,restarts=0;
  const restart=async()=>{
    await stop();
    const active=await readSlot(dataHome,'current');
    restarts++;
    if(injectFailure&&active.version===versions[1]){
      injectFailure=false;
      throw new Error('Injected candidate launch failure');
    }
    log='';
    child=spawn(process.execPath,[path.join(active.target,'dist','cli.js'),'--http'],{
      cwd:active.target,env,stdio:['ignore','pipe','pipe']});
    childExit=new Promise(resolve=>{child.once('close',resolve);child.once('error',resolve);});
    child.stdout.on('data',b=>{log=(log+b).slice(-4096);});
    child.stderr.on('data',b=>{log=(log+b).slice(-4096);});
  };
  const health=v=>waitForVersion(port,v,{attempts:20,delay:250});
  await restart();
  assert.ok(await health(versions[0]),'Baseline HTTP health failed: '+log);
  const activate=target=>withLifecycleLock(dataHome,()=>switchRuntime({dataHome,configHome,target,restart,health}));
  await activate(slots[1]);
  assert.equal((await readSlot(dataHome,'current')).version,versions[1]);
  assert.equal((await readSlot(dataHome,'previous')).version,versions[0]);
  assert.ok(await health(versions[1]));
  await activate(slots[0]);
  assert.ok(await health(versions[0]));
  assert.equal((await readSlot(dataHome,'previous')).version,versions[1]);
  injectFailure=true;
  await assert.rejects(activate(slots[1]),/SWITCH_FAILED_RECOVERED/);
  assert.equal((await readSlot(dataHome,'current')).version,versions[0]);
  assert.equal((await readSlot(dataHome,'previous')).version,versions[1]);
  assert.ok(await health(versions[0]));
  await assert.rejects(fs.access(path.join(dataHome,'.lifecycle-lock')));
  console.log(JSON.stringify({ok:true,baseline:versions[0],candidate:versions[1],realHttpRuntime:true,
    upgrade:true,rollback:true,injectedLaunchFailureRecovered:true,restarts,liveServiceTouched:false}));
}finally{
  await stop();
  if(clean)await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
