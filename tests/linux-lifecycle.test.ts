import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createServer} from 'node:http';
import {withLifecycleLock, switchRuntime, readSlot, managedPort, waitForVersion, assertIdle} from '../scripts/lib/linux-lifecycle.mjs';

async function fixture(t:test.TestContext){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'rwmcp-linux-lifecycle-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dataHome=path.join(root,'data'),configHome=path.join(root,'config');
  await fs.mkdir(path.join(configHome,'runtime'),{recursive:true});
  const slots:Record<string,string>={};
  for(const version of ['1.0.0','1.0.1','1.0.2']){
    const slot=path.join(dataHome,'versions',version);
    await fs.mkdir(path.join(slot,'dist'),{recursive:true});
    await fs.writeFile(path.join(slot,'package.json'),JSON.stringify({name:'remote-workstation-mcp',version}));
    await fs.writeFile(path.join(slot,'dist','cli.js'),'// fixture');
    slots[version]=slot;
  }
  await fs.symlink(slots['1.0.1'],path.join(dataHome,'current'));
  await fs.symlink(slots['1.0.0'],path.join(dataHome,'previous'));
  let serving='1.0.1',badVersion='',failRecovery=false,restarts=0;
  const server=createServer((_req,res)=>{
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({ok:serving!==badVersion&&!(failRecovery&&restarts>=2),version:serving}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  const port=(server.address() as {port:number}).port;
  const options={dataHome,configHome,target:slots['1.0.2'],
    restart:async()=>{restarts++;serving=(await readSlot(dataHome,'current'))!.version;},
    health:(v:string)=>waitForVersion(port,v,{attempts:2,delay:1})};
  return {dataHome,configHome,slots,options,port,setBad:(v:string)=>badVersion=v,failRecovery:()=>failRecovery=true,restarts:()=>restarts};
}
const linuxOnly={skip:process.platform!=='linux'};

test('Linux version switch and rollback preserve exact prior slots',linuxOnly,async t=>{
  const f=await fixture(t);
  await withLifecycleLock(f.dataHome,()=>switchRuntime(f.options));
  assert.equal((await readSlot(f.dataHome,'current'))?.version,'1.0.2');
  assert.equal((await readSlot(f.dataHome,'previous'))?.version,'1.0.1');
  await withLifecycleLock(f.dataHome,()=>switchRuntime({...f.options,target:f.slots['1.0.1']}));
  assert.equal((await readSlot(f.dataHome,'current'))?.version,'1.0.1');
  assert.equal((await readSlot(f.dataHome,'previous'))?.version,'1.0.2');
  assert.equal(f.restarts(),2);
});

test('Linux failed candidate restores current and original previous; proves recovery health',linuxOnly,async t=>{
  const f=await fixture(t); f.setBad('1.0.2');
  await assert.rejects(withLifecycleLock(f.dataHome,()=>switchRuntime(f.options)),/SWITCH_FAILED_RECOVERED/);
  assert.equal((await readSlot(f.dataHome,'current'))?.version,'1.0.1');
  assert.equal((await readSlot(f.dataHome,'previous'))?.version,'1.0.0');
  assert.equal(f.restarts(),2);
  await assert.rejects(fs.access(path.join(f.dataHome,'.lifecycle-lock')));
});

test('Linux unverified recovery retains lifecycle lock and prevents replay',linuxOnly,async t=>{
  const f=await fixture(t);f.setBad('1.0.2');f.failRecovery();
  await assert.rejects(withLifecycleLock(f.dataHome,()=>switchRuntime(f.options)),/RECOVERY_UNVERIFIED/);
  await fs.access(path.join(f.dataHome,'.lifecycle-lock','owner.json'));
  await assert.rejects(withLifecycleLock(f.dataHome,()=>switchRuntime(f.options)),/LIFECYCLE_BUSY/);
});

test('Linux explicit rollback can recover an unhealthy current but update cannot',linuxOnly,async t=>{
  const f=await fixture(t);f.setBad('1.0.1');
  await assert.rejects(withLifecycleLock(f.dataHome,()=>switchRuntime(f.options)),/Current runtime health/);
  assert.equal(f.restarts(),0);
  await withLifecycleLock(f.dataHome,()=>switchRuntime({...f.options,target:f.slots['1.0.0'],allowUnhealthyCurrent:true}));
  assert.equal((await readSlot(f.dataHome,'current'))?.version,'1.0.0');
});

test('Linux lifecycle rejects concurrent writers, live interlocks, corrupt records and out-of-slot aliases',linuxOnly,async t=>{
  const f=await fixture(t);
  await withLifecycleLock(f.dataHome,async()=>{
    await assert.rejects(withLifecycleLock(f.dataHome,()=>switchRuntime(f.options)),/LIFECYCLE_BUSY/);
  });
  const interlock=path.join(f.configHome,'runtime','work-session-interlocks.json');
  await fs.writeFile(interlock,JSON.stringify({version:1,records:[{pid:process.pid}]}));
  await assert.rejects(withLifecycleLock(f.dataHome,()=>switchRuntime(f.options)),/NODE_BUSY/);
  await fs.writeFile(interlock,JSON.stringify({version:1,records:[{pid:'bad'}]}));
  await assert.rejects(assertIdle(f.configHome),/Invalid lifecycle interlock PID/);
  await fs.unlink(interlock);
  const alias=path.join(f.dataHome,'versions','1.0.3');
  await fs.symlink(f.slots['1.0.2'],alias);
  await assert.rejects(withLifecycleLock(f.dataHome,()=>switchRuntime({...f.options,target:alias})),/alias forbidden/);
  assert.equal(f.restarts(),0);
});

test('managed port accepts explicit quoted values and rejects duplicate or malformed configuration',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'rwmcp-port-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const config=path.join(root,'openai.env');
  for(const value of ['18765','"18765"',"'18765'"]){
    await fs.writeFile(config,'RWMCP_PORT='+value+'\n');
    assert.equal(await managedPort(root),18765);
  }
  for(const value of ['0','65536','8683;foo','8683\nRWMCP_PORT=18765']){
    await fs.writeFile(config,'RWMCP_PORT='+value+'\n');
    await assert.rejects(managedPort(root),/managed port/i);
  }
  await fs.unlink(config);
  await fs.writeFile(path.join(root,'settings.json'),JSON.stringify({mcpPort:18765}));
  assert.equal(await managedPort(root),18765);
});
