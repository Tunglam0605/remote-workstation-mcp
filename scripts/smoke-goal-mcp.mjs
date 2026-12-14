import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const script = fileURLToPath(import.meta.url);
const runtime = path.resolve(process.argv[3] ?? path.join(path.dirname(script), '..'));
const moduleUrl = name => pathToFileURL(path.join(runtime, 'dist', name)).href;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

if (process.argv[2] === '--child') {
  const sandbox = process.env.GOAL_SMOKE_ROOT;
  assert.ok(sandbox && path.resolve(process.cwd()) === path.resolve(sandbox) && process.env.LOCALAPPDATA === sandbox && process.env.XDG_CONFIG_HOME === sandbox, 'Fixture child requires disposable isolated configuration');
  const { createContext } = await import(moduleUrl('context.js'));
  const { buildServer } = await import(moduleUrl('server.js'));
  const { StdioTransportProvider } = await import(moduleUrl('transports/stdio.js'));
  const ctx = await createContext();
  // Fixture provider is registered exclusively inside the disposable smoke process.
  ctx.workerProviders.register({
    descriptor: { id: 'goal-smoke-fixture', kind: 'custom', displayName: 'Goal smoke fixture', worktreeAssignment: false, progressReporting: false, cancellationIntent: false },
    status: async () => ({ availability: 'available' }),
    dispatch: async request => {
      await sleep(250);
      const file = path.join(process.env.GOAL_SMOKE_ROOT, 'worker-events.jsonl');
      await fs.appendFile(file, JSON.stringify({ id: request.task.id, generation: request.task.generation }) + '\n');
      return { status: 'succeeded', summary: 'Fixture operation completed' };
    }
  });
  await new StdioTransportProvider().start(() => buildServer(ctx));
} else {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rwmcp-goal-wire-'));
  let proc;
  let stderr = '';
  const pending = new Map();
  let seq = 0;
  try {
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    const policy = path.join(root, 'policy.yaml');
    await fs.writeFile(policy, JSON.stringify({version:1,mode:'workspace',workspaces:[{id:'smoke',root:workspace}]}));
    const hosts = path.join(root, 'hosts.yaml');
    await fs.writeFile(hosts, JSON.stringify({version:1,hosts:[]}));
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(RWMCP_|OPENAI_|CODEX_|ANTIGRAVITY_|GOOGLE_|CLOUDFLARED_|MCP_)/i.test(key))),
      LOCALAPPDATA: root, APPDATA: root, XDG_CONFIG_HOME: root,
      RWMCP_POLICY: policy, RWMCP_HOSTS: hosts, RWMCP_LEASE:path.join(root,'absent-lease.json'),
      RWMCP_AUDIT:path.join(root,'audit.jsonl'), RWMCP_CLIENT_ID:'goal-smoke', RWMCP_CLIENT_TYPE:'mcp-client',
      GOAL_SMOKE_ROOT:root
    };
    proc = spawn(process.execPath,[script,'--child',runtime],{cwd:root,env,stdio:['pipe','pipe','pipe'],windowsHide:true});
    proc.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-6000); });
    proc.on('exit', code => { for (const p of pending.values()) p.reject(new Error('Smoke child exited '+code+' '+stderr)); });
    readline.createInterface({input:proc.stdout}).on('line',line=>{
      let msg;try{msg=JSON.parse(line)}catch{return}
      const item=pending.get(msg.id);
      if(item){pending.delete(msg.id);msg.error?item.reject(new Error(JSON.stringify(msg.error))):item.resolve(msg.result)}
    });
    const rpc = (method,params) => new Promise((resolve,reject)=>{
      const id=++seq;
      const timer=setTimeout(()=>{pending.delete(id);reject(new Error('RPC timeout '+method+' '+stderr));},20000);
      pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v)},reject:e=>{clearTimeout(timer);reject(e)}});
      proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    });
    const tool = async (name,args) => {
      const result=await rpc('tools/call',{name,arguments:args});
      if(result.isError) throw new Error(name+': '+JSON.stringify(result.content));
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    };
    const initialize=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'goal-wire-smoke',version:'1.0.0'}});
    proc.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    const names=new Set();let cursor;
    do{const page=await rpc('tools/list',cursor?{cursor}:{});for(const t of page.tools)names.add(t.name);cursor=page.nextCursor;}while(cursor);
    for(const n of ['work_goal_start','work_goal_status','work_goal_pause','work_goal_resume'])assert.ok(names.has(n),n);
    const {session}=await tool('work_session_create',{name:'Goal wire smoke',workspace:'smoke',projectPath:'.'});
    const {objective}=await tool('work_objective_create',{workSessionId:session.id,name:'Two-task smoke',objective:'Execute two dependent fixture operations exactly once.'});
    const ids={workSessionId:session.id,objectiveId:objective.id};
    const add=async(title,dependencies)=> (await tool('work_objective_mutate',{...ids,mutation:{action:'add_task',title,dependencies,concurrencyOperation:'project.inspect',execution:{kind:'worker-provider',providerId:'goal-smoke-fixture'}}})).task;
    const a=await add('Stage A',[]);const b=await add('Stage B',[a.id]);
    const first=await tool('work_goal_start',{...ids,maxWaves:3,maxMinutes:2,maxParallel:1});
    await tool('work_goal_pause',ids);
    async function until(predicate){
      for(let i=0;i<120;i++){const s=await tool('work_goal_status',ids);if(predicate(s))return s;await sleep(50)}
      throw new Error('Goal did not reach expected state');
    }
    const paused=await until(s=>s.run?.state==='paused'&&!s.settling);
    assert.equal(paused.run.runId,first.runId);
    const resumed=await tool('work_goal_resume',{...ids,runId:first.runId});
    assert.equal(resumed.runId,first.runId);assert.equal(resumed.deadlineAt,first.deadlineAt);
    const done=await until(s=>!s.settling&&!['running','pausing'].includes(s.run?.state));
    assert.equal(done.run.state,'completed',done.run.reason);
    const lines=(await fs.readFile(path.join(root,'worker-events.jsonl'),'utf8')).trim().split(/\r?\n/).map(JSON.parse);
    assert.deepEqual(lines,[{id:a.id,generation:1},{id:b.id,generation:1}]);
    assert.ok(done.run.events.some(e=>e.kind==='resumed'));
    console.log(JSON.stringify({ok:true,server:initialize.serverInfo,goalTools:4,protocol:initialize.protocolVersion,goal:done.run.state,workerExecutions:lines.length,runIdPreserved:true,deadlinePreserved:true,fixtureProvider:true},null,2));
  } finally {
    if(proc){proc.stdin.end();const exited=new Promise(resolve=>proc.once('exit',resolve));proc.kill();await Promise.race([exited,sleep(1500)]);}
    await fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
}
