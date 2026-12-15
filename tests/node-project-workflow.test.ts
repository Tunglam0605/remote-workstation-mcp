import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { NodeProjectWorkflow, resolveNpmCli } from '../src/adapters/engineering/node-project-workflow.js';
import { runWithWorkSession } from '../src/security/execution-context.js';
import { EngineeringCommandRunner } from '../src/adapters/engineering/command-runner.js';
import { directSpec } from '../src/direct-goal-store.js';

test('Node typed scripts require caller-owned worktree, no extra arguments, and real npm executes only requested script',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'node-workflow-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const wt=path.join(root,'wt'),repo=path.join(root,'repo');await fs.mkdir(wt);await fs.mkdir(repo);
  await fs.writeFile(path.join(wt,'package.json'),JSON.stringify({name:'fixture',version:'1.0.0',scripts:{build:'node --check source.mjs',prebuild:'node -e "process.exit(17)"',test:'node test.mjs',posttest:'node -e "process.exit(18)"'}}));
  await fs.writeFile(path.join(wt,'package-lock.json'),JSON.stringify({name:'fixture',version:'1.0.0',lockfileVersion:3,packages:{'':{name:'fixture',version:'1.0.0'}}}));
  await fs.writeFile(path.join(wt,'source.mjs'),'export const answer=42;');
  await fs.writeFile(path.join(wt,'test.mjs'),'import assert from "node:assert/strict"; import {answer} from "./source.mjs"; assert.equal(answer,42);');
  const policy={assertEngineeringExecute(){},assertWrite(){},config:{engineering:{maxCommandRuntimeMs:20000},process:{maxRuntimeMs:20000,maxOutputBytes:65536,inheritEnv:['PATH','HOME','TEMP','TMP']}}};
  const paths={resolveExisting:async(_w:string,p:string)=>fs.realpath(path.resolve(root,p))};
  const worktrees={status:async(id:string)=>({sessionId:id,workspace:'w',repoPath:'repo',worktreePath:'wt'})};
  const contributions=new NodeProjectWorkflow(policy,paths,worktrees,new EngineeringCommandRunner(policy as never)).contributions();
  const ctx={workspace:'w',projectPath:'wt',parameters:{},plan:{}};
  await assert.rejects(contributions[0]!.plan(ctx),/explicit isolated Work Session/);
  await runWithWorkSession(randomUUID(),async()=>{
    await assert.rejects(contributions[0]!.plan({...ctx,projectPath:'repo'}),/does not match/);
    await assert.rejects(contributions[0]!.plan({...ctx,parameters:{file:'anything'}}),/no runtime parameters/);
    for(const contribution of contributions){
      const result=await contribution.run(ctx);
      assert.equal(result.status,'succeeded',JSON.stringify(result));
    }
    await fs.writeFile(path.join(wt,'source.mjs'),'export const answer=41;');
    assert.equal((await contributions[1]!.run(ctx)).status,'failed');
  });
});

test('npm CLI resolution is absolute and fails closed for invalid explicit selection',async()=>{
  assert.ok(path.isAbsolute(await resolveNpmCli()));
  await assert.rejects(resolveNpmCli(process.execPath,'relative.js'),/absolute/);
});
test('Node Direct Goal requires protected npm manifests',()=>{
  const input={objective:'Node check',editableFiles:['src/index.mjs'],protectedFiles:['tests/test.mjs'],criteria:[{id:'test',description:'test',workflow:'node.test'}]};
  assert.equal(directSpec.safeParse(input).success,false);
  assert.equal(directSpec.safeParse({...input,protectedFiles:[...input.protectedFiles,'package.json','package-lock.json']}).success,true);
});
