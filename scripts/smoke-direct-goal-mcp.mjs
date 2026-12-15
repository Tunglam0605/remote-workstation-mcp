import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const script=fileURLToPath(import.meta.url);
const runtime=path.resolve(process.argv[3]??path.join(path.dirname(script),'..'));
const load=name=>import(pathToFileURL(path.join(runtime,'dist',name)).href);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
if(process.argv[2]==='--child'){
  const root=process.env.DIRECT_SMOKE_ROOT;
  assert.ok(root&&process.cwd()===root&&process.env.LOCALAPPDATA===root&&process.env.XDG_CONFIG_HOME===root);
  const {createContext}=await load('context.js');
  const {buildServer}=await load('server.js');
  const {StdioTransportProvider}=await load('transports/stdio.js');
  const ctx=await createContext();
  // No fixture worker or external AI provider is registered or dispatched by this test.
  await new StdioTransportProvider().start(()=>buildServer(ctx));
}else{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'rwmcp-direct-wire-'));
  const windows=process.platform==='win32';
  const {resolveBuildTool}=await load('adapters/engineering/build-toolchain.js');
  const provider=process.env.DIRECT_TEST_BUILD_PROVIDER??(windows?'cmake':'make');
  assert.ok(['cmake','make','node'].includes(provider),'Unsupported smoke build provider');
  const resolveTool=async (name,override)=>{
    const executable=override??(await resolveBuildTool(name))?.path;
    assert.ok(executable && path.isAbsolute(executable),'Missing '+name+'; install or select an existing absolute path');
    await fs.access(executable);
    return executable;
  };
  const cmake=provider==='cmake'?await resolveTool('cmake',process.env.DIRECT_TEST_CMAKE):undefined;
  const ninja=provider==='cmake'?await resolveTool('ninja',process.env.DIRECT_TEST_NINJA):undefined;
  const make=provider==='make'?await resolveTool('make',process.env.DIRECT_TEST_MAKE):undefined;
  const gcc=provider==='node'?undefined:await resolveTool('gcc',process.env.DIRECT_TEST_CC);
  const binary=windows?'goal_check.exe':'goal_check';
  const toolDirs=[cmake,ninja,make,gcc].filter(Boolean).map(p=>path.dirname(p));
  const exec=(exe,args,cwd)=>execFileSync(exe,args,{cwd,encoding:'utf8',windowsHide:true,timeout:30000,stdio:['ignore','pipe','pipe']});
  let proc,stderr='',seq=0; const pending=new Map();
  try{
    // Tools resolved before starting the isolated server; no installation.
    const workspace=path.join(root,'workspace'),repo=path.join(workspace,'fixture');
    await fs.mkdir(path.join(repo,'.rwmcp'),{recursive:true});await fs.mkdir(path.join(repo,'src'));await fs.mkdir(path.join(repo,'include'));
    let bad,good,tests,editableFile,protectedFiles,testFile,criteria;
    if(provider==='node'){
      editableFile='src/limit.mjs';testFile='src/acceptance.mjs';
      bad='export const clamp=(value,low,high)=>value<low?low:(value>high?low:value);\n';
      good=bad.replace('value>high?low','value>high?high');
      tests='import assert from "node:assert/strict"; import {clamp} from "./limit.mjs"; assert.equal(clamp(-1,0,100),0); assert.equal(clamp(50,0,100),50); assert.equal(clamp(120,0,100),100); console.log("CLAMP_ASSERTIONS_3_PASS");\n';
      await fs.writeFile(path.join(repo,editableFile),bad);
      await fs.writeFile(path.join(repo,testFile),tests);
      await fs.writeFile(path.join(repo,'package.json'),JSON.stringify({name:'direct-node-fixture',version:'1.0.0',scripts:{build:'node --check src/limit.mjs',test:'node src/acceptance.mjs',pretest:'node -e "process.exit(9)"'}}));
      await fs.writeFile(path.join(repo,'package-lock.json'),JSON.stringify({name:'direct-node-fixture',version:'1.0.0',lockfileVersion:3,packages:{'':{name:'direct-node-fixture',version:'1.0.0'}}}));
      protectedFiles=[testFile,'package.json','package-lock.json'];
      criteria=[{id:'build',description:'Check source syntax after regression gate',workflow:'node.build',dependsOn:['compile-test']},{id:'compile-test',description:'Run immutable Node assertions',workflow:'node.test'}];
    }else{
    bad='#pragma once\n#define CLAMP_VALUE(v, lo, hi) ((v) < (lo) ? (lo) : ((v) > (hi) ? (lo) : (v)))\n';
    good=bad.replace('> (hi) ? (lo)','> (hi) ? (hi)');
    tests='#include "limit.h"\n#include <stdio.h>\ntypedef char check_low[(CLAMP_VALUE(-1,0,100)==0)?1:-1];\ntypedef char check_mid[(CLAMP_VALUE(50,0,100)==50)?1:-1];\ntypedef char check_high[(CLAMP_VALUE(120,0,100)==100)?1:-1];\nint main(void) { if(CLAMP_VALUE(-1,0,100)!=0 || CLAMP_VALUE(50,0,100)!=50 || CLAMP_VALUE(120,0,100)!=100) return 1; puts("CLAMP_ASSERTIONS_3_PASS"); return 0; }\n';
    await fs.writeFile(path.join(repo,'include','limit.h'),bad);
    await fs.writeFile(path.join(repo,'src','acceptance.c'),tests);
    const buildFile=provider==='cmake'?'CMakeLists.txt':'Makefile';
    if(provider==='cmake'){
      await fs.writeFile(path.join(repo,buildFile),'cmake_minimum_required(VERSION 3.15)\nproject(goal_fixture C)\nadd_executable(goal_check src/acceptance.c)\ntarget_include_directories(goal_check PRIVATE include)\nadd_custom_command(TARGET goal_check POST_BUILD COMMAND $<TARGET_FILE:goal_check>)\n');
    }else{
      // GNU make is already available on Ubuntu nodes; preserve immutable recipe.
      assert.ok(!windows,'Make smoke is Linux-only; use CMake on Windows');
      assert.match(gcc,/^\/[A-Za-z0-9_./-]+$/,'Compiler path must be safe for this disposable Makefile');
      await fs.writeFile(path.join(repo,buildFile),'.PHONY: all\nall:\n\tmkdir -p build\n\t'+gcc+' -std=c11 -Iinclude src/acceptance.c -o build/goal_check\n\t./build/goal_check\n');
    }
    await fs.writeFile(path.join(repo,'.gitignore'),'build/\n');
    await fs.writeFile(path.join(repo,'.rwmcp','project.yaml'),JSON.stringify({version:1,id:'direct-compiler-fixture',kind:'generic',firmware:{buildProvider:provider,buildDir:'build'}}));
    editableFile='include/limit.h'; protectedFiles=['src/acceptance.c',buildFile,'.rwmcp/project.yaml']; testFile='src/acceptance.c';
    criteria=[{id:'compile-test',description:'Compile and execute all three assertions',workflow:'firmware.build'}];
    }
    const lifecycle=process.env.DIRECT_TEST_FILE_LIFECYCLE==='1';
    const fileLifecycle=lifecycle?[{file:'new.txt',operation:'create'},{file:'obsolete.txt',operation:'delete'}]:undefined;
    if(lifecycle)await fs.writeFile(path.join(repo,'obsolete.txt'),'committed obsolete content');
    exec('git',['init','-q'],repo);exec('git',['config','core.autocrlf','false'],repo);exec('git',['add','.'],repo);
    exec('git',['-c','user.name=Direct Goal Acceptance','-c','user.email=goal-test@localhost','commit','-qm','test: seed clamp source fault'],repo);
    const policy=path.join(root,'policy.yaml'),hosts=path.join(root,'hosts.yaml');
    await fs.writeFile(policy,JSON.stringify({version:1,mode:'workspace',workspaces:[{id:'smoke',root:workspace}],process:{allowExecutables:['git'],inheritEnv:['PATH','HOME','LANG','TEMP','TMP'],maxRuntimeMs:60000}}));
    await fs.writeFile(hosts,JSON.stringify({version:1,hosts:[]}));
    const env={
      ...Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(RWMCP_|OPENAI_|CODEX_|ANTIGRAVITY_|GOOGLE_|CLOUDFLARED_|MCP_)/i.test(k))),
      LOCALAPPDATA:root,APPDATA:root,XDG_CONFIG_HOME:root,RWMCP_POLICY:policy,RWMCP_HOSTS:hosts,RWMCP_LEASE:path.join(root,'no-lease.json'),RWMCP_AUDIT:path.join(root,'audit.jsonl'),
      RWMCP_CLIENT_ID:'direct-wire-test',RWMCP_CLIENT_TYPE:'mcp-client',DIRECT_SMOKE_ROOT:root,
      PATH:process.env.DIRECT_TEST_NO_TOOL_PATH==='1'&&windows? (process.env.PATH??'').split(path.delimiter).filter(d=>!toolDirs.some(p=>path.resolve(p).toLowerCase()===path.resolve(d).toLowerCase())).join(path.delimiter):[...toolDirs,process.env.PATH].join(path.delimiter)
    };
    const startServer=()=>{
      assert.equal(pending.size,0);
      stderr='';
      const child=spawn(process.execPath,[script,'--child',runtime],{cwd:root,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
      proc=child;
      child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-6000)});
      child.on('exit',code=>{
        for(const item of pending.values())item.reject(new Error('Child exited '+code+' '+stderr));
        pending.clear();
      });
      readline.createInterface({input:child.stdout}).on('line',line=>{
        let msg;try{msg=JSON.parse(line)}catch{return}const item=pending.get(msg.id);
        if(item){pending.delete(msg.id);msg.error?item.reject(new Error(JSON.stringify(msg.error))):item.resolve(msg.result)}
      });
    };
    const restartServer=async()=>{
      assert.equal(pending.size,0,'No action may be in flight at a planned restart');
      const child=proc;
      const closed=new Promise(resolve=>child.once('close',()=>resolve(true)));
      child.stdin.end();child.kill();
      assert.equal(await Promise.race([closed,sleep(5000).then(()=>false)]),true,'Fixture server did not exit');
      proc=undefined;
      startServer();
    };
    startServer();
    const rpc=(method,params)=>new Promise((resolve,reject)=>{
      const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(new Error('RPC timeout '+method+' '+stderr));},30000);
      pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v)},reject:e=>{clearTimeout(timer);reject(e)}});
      proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    });
    const tool=async(name,args)=>{
      const v=await rpc('tools/call',{name,arguments:args});
      if(v.isError)throw new Error(name+': '+JSON.stringify(v.content));
      return v.structuredContent??JSON.parse(v.content[0].text);
    };
    const initialize=async()=>{
      const result=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'direct-goal-wire-smoke',version:'1.0.0'}});
      proc.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
      return result;
    };
    const init=await initialize();
    const names=new Set();let cursor;
    do{const page=await rpc('tools/list',cursor?{cursor}:{});for(const t of page.tools)names.add(t.name);cursor=page.nextCursor;}while(cursor);
    for(const n of ['start','status','edit','file','verify','checkpoint','pause','resume','complete'])assert.ok(names.has('work_direct_goal_'+n),n);
    const {session}=await tool('work_session_create',{name:'Direct compiler smoke',workspace:'smoke',projectPath:'fixture'});
    const wt=await tool('work_session_worktree_prepare',{sessionId:session.id,workspace:'smoke',repoPath:'fixture'});
    const wtAbs=path.join(workspace,wt.worktreePath);
    if(provider==='cmake')exec(cmake,['-S',wtAbs,'-B',path.join(wtAbs,'build'),'-G','Ninja','-DCMAKE_MAKE_PROGRAM='+ninja,'-DCMAKE_C_COMPILER='+gcc],wtAbs);
    const leased=process.env.DIRECT_TEST_TURN_LEASE==='1';
    const turnA=randomUUID(),turnB=randomUUID();
    let start=await tool('work_direct_goal_start',{sessionId:session.id,spec:{objective:'Correct clamp upper bound and retain immutable compile/run assertions',editableFiles:[editableFile],protectedFiles,criteria,maxActions:8,maxMinutes:3,...(leased?{leaseRequired:true}:{}),...(fileLifecycle?{fileLifecycle}:{})}});
    const ref={sessionId:session.id,runId:start.runId};
    if(leased){
      assert.equal(start.continuation.reason,'turn-lease-required');
      await assert.rejects(tool('work_direct_goal_verify',{...ref,expectedRevision:start.revision,criterionId:'compile-test'}),/TURN_LEASE_REQUIRED/);
      start=await tool('work_direct_goal_resume',{...ref,expectedRevision:start.revision,turnId:turnA});
      ref.turnId=turnA;
      await assert.rejects(tool('work_direct_goal_resume',{...ref,expectedRevision:start.revision,turnId:turnB}),/TURN_LEASE_HELD/);
    }
    let fileActions=0,rollbackCommit;
    if(lifecycle){
      assert.equal(start.continuation.reason,'approved-file-lifecycle-pending');
      await assert.rejects(tool('work_direct_goal_file',{...ref,expectedRevision:start.revision,file:testFile,operation:'delete',expectedSha256:'0'.repeat(64)}),/NOT_APPROVED/);
      const created=await tool('work_direct_goal_file',{...ref,expectedRevision:start.revision,file:'new.txt',operation:'create',content:'new approved content'});
      assert.equal(created.actions.at(-1).status,'succeeded',JSON.stringify(created.actions.at(-1)));
      await assert.rejects(tool('work_direct_goal_file',{...ref,expectedRevision:created.revision,file:'new.txt',operation:'create',content:'overwrite'}),/INVALID_CREATE/);
      const obsolete=await tool('fs_read',{workspace:'smoke',path:wt.worktreePath+'/obsolete.txt'});
      await fs.writeFile(path.join(wtAbs,'obsolete.txt'),'uncommitted modification');
      const modified=await tool('fs_read',{workspace:'smoke',path:wt.worktreePath+'/obsolete.txt'});
      await assert.rejects(tool('work_direct_goal_file',{...ref,expectedRevision:created.revision,file:'obsolete.txt',operation:'delete',expectedSha256:modified.sha256}),/DELETE_UNCOMMITTED_BYTES/);
      assert.equal(await fs.readFile(path.join(wtAbs,'obsolete.txt'),'utf8'),'uncommitted modification');
      await fs.writeFile(path.join(wtAbs,'obsolete.txt'),'committed obsolete content');
      await assert.rejects(tool('work_direct_goal_file',{...ref,expectedRevision:created.revision,file:'obsolete.txt',operation:'delete',expectedSha256:'0'.repeat(64)}),/DELETE_HASH_MISMATCH/);
      start=await tool('work_direct_goal_file',{...ref,expectedRevision:created.revision,file:'obsolete.txt',operation:'delete',expectedSha256:obsolete.sha256});
      assert.equal(start.actions.at(-1).status,'succeeded',JSON.stringify(start.actions.at(-1)));
      rollbackCommit=start.actions.at(-1).rollbackCommit;
      assert.match(rollbackCommit,/^[a-f0-9]{40,64}$/);
      fileActions=2;
    }
    assert.equal(start.continuation.disposition,'verify');
    assert.equal(start.continuation.trigger.serverStartsModelTurn,false);
    assert.equal(start.continuation.nextTool,'work_direct_goal_verify');
    await assert.rejects(tool('work_direct_goal_complete',{...ref,expectedRevision:start.revision}),/ACCEPTANCE_MISSING/);
    if(provider==='node'){
      assert.equal(start.continuation.args.criterionId,'compile-test');
      await assert.rejects(tool('work_direct_goal_verify',{...ref,expectedRevision:start.revision,criterionId:'build'}),/DEPENDENCY_UNVERIFIED/);
    }
    const failed=await tool(start.continuation.nextTool,start.continuation.args);
    assert.equal(failed.state,'active',JSON.stringify(failed.actions.at(-1)));assert.equal(failed.actions.at(-1).failure,'source');
    assert.equal(failed.continuation.disposition,'repair');
    await assert.rejects(tool('work_direct_goal_verify',{...ref,expectedRevision:start.revision,criterionId:'compile-test'}),/STALE_REVISION/);
    const checkpoint=await tool('work_direct_goal_checkpoint',{...ref,expectedRevision:failed.revision,nextAction:'Repair upper-bound branch only'});
    const paused=await tool('work_direct_goal_pause',{...ref,expectedRevision:checkpoint.revision});
    assert.equal(paused.continuation.disposition,'hold');
    if(leased){
      // Handoff crosses an actual disposable server process boundary.
      await restartServer();
      await initialize();
      const persisted=await tool('work_direct_goal_status',{sessionId:session.id,turnId:turnB});
      assert.equal(persisted.run.runId,start.runId);
      assert.equal(persisted.run.revision,paused.revision);
      assert.equal(persisted.run.deadlineAt,start.deadlineAt);
      assert.equal(persisted.run.actions.length,2+fileActions);
      assert.equal(persisted.run.state,'paused');
      assert.equal(persisted.continuation.disposition,'hold');
      ref.turnId=turnB;
    }
    const resumed=await tool('work_direct_goal_resume',{...ref,expectedRevision:paused.revision});
    if(leased){
      assert.equal(resumed.turnLease.holder,turnB);
      await assert.rejects(tool('work_direct_goal_verify',{...ref,turnId:turnA,expectedRevision:resumed.revision,criterionId:'compile-test'}),/TURN_LEASE_REQUIRED/);
    }
    assert.equal(resumed.runId,start.runId);assert.equal(resumed.deadlineAt,start.deadlineAt);assert.equal(resumed.actions.length,2+fileActions);
    assert.equal(resumed.continuation.disposition,'repair');
    const read=await tool('fs_read',{workspace:'smoke',path:wt.worktreePath+'/'+editableFile});
    // This explicit patch is supplied by the client (ChatGPT-authored test), never a worker.
    const edited=await tool('work_direct_goal_edit',{...ref,expectedRevision:resumed.revision,file:editableFile,find:provider==='node'?'value>high?low':'> (hi) ? (lo)',replace:provider==='node'?'value>high?high':'> (hi) ? (hi)',expectedSha256:read.sha256});
    assert.equal(edited.actions.at(-1).status,'succeeded',JSON.stringify(edited.actions.at(-1)));
    let passed=edited;
    for(const c of (provider==='node'?[criteria[1],criteria[0]]:criteria)){
      assert.equal(passed.continuation.nextTool,'work_direct_goal_verify');
      assert.equal(passed.continuation.args.criterionId,c.id);
      passed=await tool(passed.continuation.nextTool,passed.continuation.args);
      assert.equal(passed.actions.at(-1).status,'succeeded',JSON.stringify(passed.actions.at(-1)));
    }
    assert.equal(passed.continuation.disposition,'complete');
    const done=await tool(passed.continuation.nextTool,passed.continuation.args);
    assert.equal(done.state,'completed');assert.equal(done.evidence.length,criteria.length);
    assert.equal(done.continuation.disposition,'stop');
    const status=await tool('work_direct_goal_status',{sessionId:session.id});
    assert.equal(status.run.state,'completed');
    assert.equal(status.continuation.disposition,'stop');
    assert.equal(await fs.readFile(path.join(wtAbs,testFile),'utf8'),tests);
    assert.equal(await fs.readFile(path.join(wtAbs,editableFile),'utf8'),good);
    assert.equal(await fs.readFile(path.join(repo,editableFile),'utf8'),bad);
    assert.equal((provider==='node'?exec(process.execPath,[path.join(wtAbs,testFile)],wtAbs):exec(path.join(wtAbs,'build',binary),[],wtAbs)).trim(),'CLAMP_ASSERTIONS_3_PASS');
    if(lifecycle){
      assert.equal(await fs.readFile(path.join(wtAbs,'new.txt'),'utf8'),'new approved content');
      await assert.rejects(fs.access(path.join(wtAbs,'obsolete.txt')));
      await assert.rejects(fs.access(path.join(repo,'new.txt')));
      assert.equal(await fs.readFile(path.join(repo,'obsolete.txt'),'utf8'),'committed obsolete content');
      assert.equal(exec('git',['cat-file','blob',rollbackCommit+':obsolete.txt'],wtAbs),'committed obsolete content');
    }
    console.log(JSON.stringify({ok:true,server:init.serverInfo,protocol:init.protocolVersion,directTools:9,fileLifecycleVerified:lifecycle,platform:process.platform,provider,runId:done.runId,state:done.state,actions:done.actions.map(a=>({kind:a.kind,status:a.status,failure:a.failure,workflowRunId:a.workflowRunId})),assertions:3,originalUnchanged:true,protectedFilesUnchanged:true,deadlinePreserved:true,workerDispatches:0,clientSuppliedPatch:true,continuationWireVerified:true,turnLeaseVerified:leased,restartHandoffVerified:leased,dependencyGraphVerified:provider==='node',realCompiler:provider!=='node',realNodeScripts:provider==='node',criteria:criteria.length},null,2));
  }finally{
    if(proc){proc.stdin.end();const exited=new Promise(r=>proc.once('exit',r));proc.kill();await Promise.race([exited,sleep(1500)]);}
    await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
}
