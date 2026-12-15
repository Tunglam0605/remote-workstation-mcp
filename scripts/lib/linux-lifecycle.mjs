import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseSemver } from './semver.mjs';

const exec = promisify(execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function activeWorkSessionInterlocks(configHome) {
  const file=path.join(configHome,'runtime','work-session-interlocks.json');
  const assertNoWriter=async()=>{
    try { await fs.lstat(file+'.write-lock'); }
    catch(error) { if(error.code==='ENOENT')return; throw error; }
    throw new Error('NODE_BUSY: INTERLOCK_WRITE_BUSY; inspect outstanding journal writer.');
  };
  await assertNoWriter();
  let data;
  try {
    data = JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await assertNoWriter();
    return [];
  }
  await assertNoWriter();
  if (data?.version !== 1 || !Array.isArray(data.records)) throw new Error('Invalid lifecycle interlock state.');
  // Validate every record before deciding that any record is stale.
  for (const record of data.records)
    if (!Number.isSafeInteger(record?.pid) || record.pid <= 0) throw new Error('Invalid lifecycle interlock PID.');
  return data.records.filter(record => {
    try { process.kill(record.pid,0); return true; }
    catch (error) {
      if (error.code === 'ESRCH') return false;
      if (error.code === 'EPERM') return true;
      throw error;
    }
  });
}

export async function assertIdle(configHome) {
  if ((await activeWorkSessionInterlocks(configHome)).length) throw new Error('NODE_BUSY: active Work Session interlock.');
}

// Single-writer lease for managed install, update and rollback. A crash leaves a
// lock for explicit owner inspection; do not steal or guess that it is stale.
export async function withLifecycleLock(dataHome, fn) {
  await fs.mkdir(dataHome,{recursive:true,mode:0o700});
  const lock=path.join(dataHome,'.lifecycle-lock');
  try { await fs.mkdir(lock,{mode:0o700}); }
  catch(error) { if(error.code==='EEXIST')throw new Error('LIFECYCLE_BUSY: inspect existing transaction lock.'); throw error; }
  let retain=false;
  try {
    await fs.writeFile(path.join(lock,'owner.json'),JSON.stringify({pid:process.pid,startedAt:new Date().toISOString()})+'\n',{flag:'wx',mode:0o600});
    return await fn();
  } catch(error) {
    retain=error?.code==='RECOVERY_UNVERIFIED';
    throw error;
  } finally {
    if(!retain){
      await fs.rm(path.join(lock,'switch.json'),{force:true});
      await fs.rm(path.join(lock,'owner.json'),{force:true});
      await fs.rmdir(lock);
    }
  }
}

export async function readSlot(dataHome, pointer) {
  const link=path.join(dataHome,pointer);
  try {
    if (!(await fs.lstat(link)).isSymbolicLink()) throw new Error('Pointer must be a symlink: '+pointer);
  } catch (error) {
    if(error.code==='ENOENT')return null;
    throw error;
  }
  return validateSlot(dataHome,await fs.realpath(link));
}

export async function validateSlot(dataHome, target) {
  const versions=await fs.realpath(path.join(dataHome,'versions'));
  const real=await fs.realpath(target);
  const relative=path.relative(versions,real);
  if(!relative||relative.startsWith('..')||path.isAbsolute(relative)||relative.includes(path.sep)||!parseSemver(relative)||!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(relative))
    throw new Error('Target must be a direct version slot.');
  if(!(await fs.lstat(target)).isDirectory()||path.resolve(target)!==real)throw new Error('Version slot alias forbidden.');
  const pkg=JSON.parse(await fs.readFile(path.join(real,'package.json'),'utf8'));
  if(pkg.name!=='remote-workstation-mcp'||pkg.version!==relative)throw new Error('Slot package identity mismatch.');
  await fs.access(path.join(real,'dist','cli.js'));
  return {target:real,version:relative};
}

async function setPointer(dataHome, name, slot) {
  const dest=path.join(dataHome,name);
  if(!slot){
    const stat=await fs.lstat(dest).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
    if(stat&&!stat.isSymbolicLink())throw new Error('Pointer is not a symlink.');
    if(stat)await fs.unlink(dest);
    return;
  }
  const tmp=path.join(dataHome,'.'+name+'-'+randomUUID());
  try { await fs.symlink(slot.target,tmp); await fs.rename(tmp,dest); }
  finally { await fs.rm(tmp,{force:true}); }
}

// Caller holds the lifecycle lock and has qualified a new immutable slot.
// Do not publish previous until the new runtime is healthy. A failed switch
// restores current and validates recovery; never call an unsuccessful restart a rollback.
export async function switchRuntime({dataHome,configHome,target,restart,health,allowUnhealthyCurrent=false}) {
  await assertIdle(configHome);
  const old=await readSlot(dataHome,'current');
  const previous=await readSlot(dataHome,'previous');
  const next=await validateSlot(dataHome,target);
  if(!old)throw new Error('No current installation; use initial installer.');
  if(old.target===next.target)throw new Error('Target is already active.');
  if(!allowUnhealthyCurrent&&!await health(old.version))throw new Error('Current runtime health is unverified; manual recovery required.');
  await assertIdle(configHome);
  // Persist original pointers before activation. Interrupted transactions
  // retain the lock and recovery journal for explicit owner inspection.
  const journal=path.join(dataHome,'.lifecycle-lock','switch.json');
  const handle=await fs.open(journal,'wx',0o600);
  try {
    await handle.writeFile(JSON.stringify({version:1,old,previous,next,startedAt:new Date().toISOString()})+'\n');
    await handle.sync();
  }finally{await handle.close();}
  await setPointer(dataHome,'current',next);
  try {
    await restart();
    if(!await health(next.version))throw new Error('Target version health check failed.');
    await setPointer(dataHome,'previous',old);
    return {current:next.version,previous:old.version};
  }catch(error){
    try{
      await setPointer(dataHome,'current',old);
      await setPointer(dataHome,'previous',previous);
      await restart();
      if(!await health(old.version))throw new Error('Original version health check failed.');
    }catch(recovery){
      throw Object.assign(new Error('RECOVERY_UNVERIFIED: '+String(recovery.message),{cause:error}),{code:'RECOVERY_UNVERIFIED'});
    }
    throw new Error('SWITCH_FAILED_RECOVERED: '+String(error.message),{cause:error});
  }
}

export async function managedPort(configHome) {
  let text='';
  try { text=await fs.readFile(path.join(configHome,'openai.env'),'utf8'); }
  catch(e) { if(e.code!=='ENOENT')throw e; }
  const lines=text.split(/\r?\n/).filter(line=>/^\s*RWMCP_PORT\s*=/.test(line));
  if(lines.length>1)throw new Error('Duplicate managed port.');
  let settingsPort;
  if(!lines.length){
    try {
      const settings=JSON.parse((await fs.readFile(path.join(configHome,'settings.json'),'utf8')).replace(/^\uFEFF/,''));
      if(settings?.mcpPort!==undefined)settingsPort=String(settings.mcpPort);
    }catch(e){if(e.code!=='ENOENT')throw e;}
  }
  const value=lines.length?lines[0].slice(lines[0].indexOf('=')+1).trim():settingsPort??process.env.RWMCP_PORT??'8683';
  const match=/^(?:([0-9]{1,5})|"([0-9]{1,5})"|'([0-9]{1,5})')$/.exec(value);
  const port=Number(match?.slice(1).find(Boolean));
  if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Invalid managed port.');
  return port;
}

export async function waitForVersion(port,version,{attempts=20,delay=500}={}) {
  for(let i=0;i<attempts;i++){
    try{
      const response=await fetch('http://127.0.0.1:'+port+'/healthz',{redirect:'error',signal:AbortSignal.timeout(1000)});
      if(response.ok){const body=await response.json();if(body?.ok===true&&body.version===version)return true;}
    }catch{}
    if(i+1<attempts)await sleep(delay);
  }
  return false;
}

export async function verifyInstalledCli(slot,version){
  const {stdout}=await exec(process.execPath,[path.join(slot,'dist','cli.js'),'--version'],{cwd:slot,timeout:10000,maxBuffer:65536,windowsHide:true});
  if(stdout.trim()!==version)throw new Error('Runtime CLI version mismatch.');
}
