import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveBuildTool } from '../src/adapters/engineering/build-toolchain.js';

test('owner override wins; invalid explicit override fails closed',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'build-tools-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const exe=path.join(root,process.platform==='win32'?'cmake.exe':'cmake');
  await fs.writeFile(exe,'fixture',{mode:0o700});
  assert.deepEqual(await resolveBuildTool('cmake',{env:{RWMCP_CMAKE_EXECUTABLE:exe,PATH:''}}),{path:await fs.realpath(exe),source:'owner-override'});
  await assert.rejects(resolveBuildTool('cmake',{env:{RWMCP_CMAKE_EXECUTABLE:path.join(root,'absent')}}),/Configured toolchain/);
  await assert.rejects(resolveBuildTool('cmake',{env:{RWMCP_CMAKE_EXECUTABLE:'relative'}}),/absolute/);
});
test('Windows known roots resolve CMake, Ninja and PlatformIO without PATH; ambiguous versions fail closed',{skip:process.platform!=='win32'},async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'build-tools-win-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const env={PATH:'',ProgramFiles:path.join(root,'pf'),RWMCP_ESPRESSIF_HOME:path.join(root,'esp')};
  const cm=path.join(root,'esp','tools','cmake','4.0.3','bin','cmake.exe');
  const ni=path.join(root,'esp','tools','ninja','1.12.1','ninja.exe');
  const pio=path.join(root,'.platformio','penv','Scripts','pio.exe');
  for(const f of [cm,ni,pio]){await fs.mkdir(path.dirname(f),{recursive:true});await fs.writeFile(f,'fixture');}
  for(const [tool,file] of [['cmake',cm],['ninja',ni],['platformio',pio]] as const)
    assert.deepEqual(await resolveBuildTool(tool,{env,home:root}),{path:await fs.realpath(file),source:'known-install'});
  const other=path.join(root,'esp','tools','cmake','3.30','bin','cmake.exe');
  await fs.mkdir(path.dirname(other),{recursive:true});await fs.writeFile(other,'fixture');
  await assert.rejects(resolveBuildTool('cmake',{env,home:root}),/ambiguous/);
});
test('absolute PATH entries take precedence; directories are not executables',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'build-tools-path-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,process.platform==='win32'?'pio.exe':'pio');
  await fs.writeFile(file,'fixture',{mode:0o700});
  assert.deepEqual(await resolveBuildTool('platformio',{env:{PATH:root}}),{path:await fs.realpath(file),source:'path'});
  await assert.rejects(resolveBuildTool('platformio',{env:{RWMCP_PLATFORMIO_EXECUTABLE:root}}),/not found/);
});
