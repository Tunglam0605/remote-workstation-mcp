import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {withLifecycleLock,readSlot,managedPort,switchRuntime,waitForVersion,verifyInstalledCli,validateSlot,assertIdle} from './lib/linux-lifecycle.mjs';

import {compareSemver} from './lib/semver.mjs';

const home=os.homedir();
const dataHome=process.env.RWMCP_HOME??path.join(home,'.local/share/remote-workstation-mcp');
const configHome=process.env.RWMCP_CONFIG_HOME??path.join(home,'.config/remote-workstation-mcp');
const exec=promisify(execFile);
const args=process.argv.slice(2);
const activate=args.length===2&&args[0]==='--activate';
if(args.length&&!activate)throw new Error('Usage: rollback-user.mjs [--activate <version>]');
if(activate&&!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(args[1]))throw new Error('Invalid target version.');
await withLifecycleLock(dataHome,async()=>{
  await assertIdle(configHome);
  const target=activate?await validateSlot(dataHome,path.join(dataHome,'versions',args[1])):await readSlot(dataHome,'previous');
  if(!target)throw new Error('No previous installation available.');
  if(activate){
    const current=await readSlot(dataHome,'current');
    if(!current||compareSemver(target.version,current.version)<=0)throw new Error('Activation requires a newer version; use explicit rollback for a downgrade.');
  }
  await verifyInstalledCli(target.target,target.version);
  const port=await managedPort(configHome);
  const direct=path.join(home,'.config/systemd/user/remote-workstation-mcp-openai.service');
  const service=await fs.access(direct).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;})?'remote-workstation-mcp-openai.service':'remote-workstation-mcp.service';
  const result=await switchRuntime({dataHome,configHome,target:target.target,
    restart:()=>exec('systemctl',['--user','restart',service],{timeout:30000}),
    health:v=>waitForVersion(port,v),allowUnhealthyCurrent:!activate});
  console.log(JSON.stringify(result));
});