#!/usr/bin/env node
// Compare actual MCP tools/list contracts without calling a registered tool.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import readline from 'node:readline';

if(process.argv.length!==4)throw new Error('Usage: node scripts/smoke-runtime-contract.mjs <baseline-runtime> <candidate-runtime>');
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const same=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
async function capture(input){
  const runtime=await fs.realpath(input);
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'rwmcp-contract-'));
  const workspace=path.join(root,'workspace');
  const config=path.join(root,'config');
  await fs.mkdir(workspace);await fs.mkdir(config);
  const policy=path.join(config,'policy.yaml'),hosts=path.join(config,'hosts.yaml');
  await fs.writeFile(policy,[
    'version: 1','mode: workspace','workspaces:','  - id: smoke','    root: '+JSON.stringify(workspace),'    readOnly: true',
    'filesystem:','  maxReadBytes: 1048576','  maxWriteBytes: 1048576',
    'search:','  maxResults: 20','  maxFiles: 100','  maxFileBytes: 1048576',
    'process:','  allowExecutables: [node]','  inheritEnv: [PATH, HOME, LANG]','  maxOutputBytes: 65536','  maxRuntimeMs: 30000',
    'tasks: {}','fullControl:','  allowRawShell: false','  allowHostFilesystem: false','privileged:','  allowSudo: false','  maxRuntimeMs: 30000',''
  ].join('\n'),{mode:0o600});
  await fs.writeFile(hosts,'version: 1\nhosts: []\n',{mode:0o600});
  const env={PATH:process.env.PATH??'',HOME:root,USERPROFILE:root,LOCALAPPDATA:root,APPDATA:root,XDG_CONFIG_HOME:root,
    XDG_DATA_HOME:root,XDG_STATE_HOME:root,TMPDIR:root,TEMP:root,TMP:root,
    SystemRoot:process.env.SystemRoot??'',WINDIR:process.env.WINDIR??'',COMSPEC:process.env.COMSPEC??'',
    LANG:'C.UTF-8',RWMCP_POLICY:policy,RWMCP_HOSTS:hosts,RWMCP_LEASE:path.join(root,'lease.json'),
    RWMCP_AUDIT:path.join(root,'audit.jsonl'),RWMCP_CLIENT_ID:'contract-smoke',RWMCP_CLIENT_TYPE:'ci-smoke'};
  const child=spawn(process.execPath,[path.join(runtime,'dist','cli.js'),'--stdio'],{cwd:root,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
  let seq=0,stderr='',closed=false;
  const pending=new Map();
  const ended=new Promise(resolve=>{
    child.once('close',()=>{closed=true;resolve();});
    child.once('error',e=>{stderr+=String(e);});
  });
  child.stderr.on('data',b=>{stderr=(stderr+b).slice(-2048);});
  const lines=readline.createInterface({input:child.stdout});
  lines.on('line',line=>{
    let msg;try{msg=JSON.parse(line);}catch{return;}
    const waiter=pending.get(msg.id);
    if(!waiter)return;
    pending.delete(msg.id);clearTimeout(waiter.timer);
    msg.error?waiter.reject(new Error(JSON.stringify(msg.error))):waiter.resolve(msg.result);
  });
  child.on('close',()=>{for(const w of pending.values()){clearTimeout(w.timer);w.reject(new Error('MCP process closed: '+stderr));}pending.clear();});
  const request=(method,params={})=>new Promise((resolve,reject)=>{
    const id=++seq;
    const timer=setTimeout(()=>{pending.delete(id);reject(new Error('MCP request timeout: '+method+' '+stderr));},15000);
    pending.set(id,{resolve,reject,timer});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  });
  try{
    const info=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'contract-smoke',version:'1.0.0'}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    const tools=new Map();
    let cursor, pages=0;
    do{
      const page=await request('tools/list',cursor?{cursor}:{});
      for(const t of page.tools??[]){assert.ok(!tools.has(t.name),'duplicate tool '+t.name);tools.set(t.name,t.inputSchema??{});}
      cursor=page.nextCursor;
      if(++pages>50)throw new Error('Pagination limit exceeded.');
    }while(cursor);
    return {version:info.serverInfo.version,tools};
  }finally{
    lines.close();child.stdin.end();
    if(!closed)child.kill();
    const stopped=await Promise.race([ended.then(()=>true),new Promise(r=>setTimeout(()=>r(false),3000))]);
    if(!stopped){child.kill('SIGKILL');await Promise.race([ended,new Promise(r=>setTimeout(r,3000))]);}
    if(!closed)throw new Error('Disposable contract process termination unverified: '+root);
    await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
}
const baseline=await capture(process.argv[2]),candidate=await capture(process.argv[3]);
const removed=[],added=[],changed=[],structuralRisks=[];
for(const [name,oldSchema] of baseline.tools){
  if(!candidate.tools.has(name)){removed.push(name);continue;}
  const newSchema=candidate.tools.get(name);
  if(same(oldSchema,newSchema))continue;
  changed.push(name);
  const oldProps=oldSchema.properties??{},newProps=newSchema.properties??{};
  const missingProperties=Object.keys(oldProps).filter(k=>!(k in newProps));
  const newRequired=(newSchema.required??[]).filter(k=>!(oldSchema.required??[]).includes(k));
  const changedProperties=Object.keys(oldProps).filter(k=>k in newProps&&!same(oldProps[k],newProps[k]));
  if(missingProperties.length||newRequired.length||changedProperties.length)
    structuralRisks.push({name,missingProperties,newRequired,changedProperties});
}
for(const name of candidate.tools.keys())if(!baseline.tools.has(name))added.push(name);
console.log(JSON.stringify({baseline:baseline.version,candidate:candidate.version,baselineTools:baseline.tools.size,
  candidateTools:candidate.tools.size,removed:removed.sort(),added:added.sort(),changed:changed.sort(),
  structuralRisks,actualToolCalls:0,scope:'isolated workspace stdio tool listing; schema differences require review'},null,2));
if(removed.length||structuralRisks.some(r=>r.missingProperties.length||r.newRequired.length))process.exitCode=1;
