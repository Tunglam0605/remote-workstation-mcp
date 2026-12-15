#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec=promisify(execFile);
const root=fileURLToPath(new URL('..',import.meta.url));
const destination=path.resolve(process.argv[2]??'.');
if(process.argv.length!==3)throw new Error('Usage: node scripts/pack-release.mjs <existing destination directory>');
if(!(await fs.stat(destination)).isDirectory())throw new Error('Destination must be a directory.');
const pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));
const lock=JSON.parse(await fs.readFile(path.join(root,'package-lock.json'),'utf8'));
if(pkg.name!=='remote-workstation-mcp'||pkg.name!==lock.name||pkg.version!==lock.version||
   lock.lockfileVersion!==3||lock.packages?.['']?.version!==pkg.version)
  throw new Error('Package and dependency lock identities differ.');
const name=pkg.name+'-'+pkg.version+'.tgz';
if(!/^[A-Za-z0-9.-]+\.tgz$/.test(name))throw new Error('Unsafe archive name.');
const npmPath=[path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js'),
  path.join(path.dirname(process.execPath),'..','lib','node_modules','npm','bin','npm-cli.js')];
if(process.env.RWMCP_NPM_CLI)npmPath.unshift(process.env.RWMCP_NPM_CLI);
let npm;
for(const candidate of npmPath){
  if(path.isAbsolute(candidate)&&(await fs.stat(candidate).catch(()=>null))?.isFile()){npm=candidate;break;}
}
if(!npm)throw new Error('npm CLI not found beside active Node runtime.');
const temp=await fs.mkdtemp(path.join(os.tmpdir(),'rwmcp-release-pack-'));
try{
  // Run all existing source prepack gates, then embed the exact reviewed lock
  // in the disposable package. npm pack deliberately excludes package-lock.json.
  const runNpm=(args,cwd)=>exec(process.execPath,[npm,...args],{cwd,timeout:180000,maxBuffer:4*1024*1024,windowsHide:true});
  const first=await runNpm(['pack','--pack-destination',temp,'--silent'],root);
  if(first.stderr)process.stderr.write(first.stderr);
  if(first.stdout.trim()!==name)throw new Error('Unexpected source package name.');
  const extracted=path.join(temp,'stage');
  await fs.mkdir(extracted);
  await exec('tar',['-xzf',path.join(temp,name),'--strip-components=1','-C',extracted],{timeout:30000});
  const sourceManifest=JSON.parse(await fs.readFile(path.join(extracted,'package.json'),'utf8'));
  if(sourceManifest.name!==pkg.name||sourceManifest.version!==pkg.version)throw new Error('Packed manifest mismatch.');
  await fs.copyFile(path.join(root,'package-lock.json'),path.join(extracted,'npm-shrinkwrap.json'),fs.constants.COPYFILE_EXCL);
  const finalDir=path.join(temp,'final');
  await fs.mkdir(finalDir);
  const second=await runNpm(['pack','--ignore-scripts','--pack-destination',finalDir,'--silent'],extracted);
  if(second.stderr)process.stderr.write(second.stderr);
  if(second.stdout.trim()!==name)throw new Error('Unexpected locked package name.');
  const archive=path.join(finalDir,name);
  const list=async file=>(await exec('tar',['-tf',file],{timeout:30000,maxBuffer:4*1024*1024})).stdout.trim().split(/\r?\n/).sort();
  const original=await list(path.join(temp,name));
  const locked=(await list(archive)).filter(f=>f!=='package/npm-shrinkwrap.json');
  if(JSON.stringify(original)!==JSON.stringify(locked))throw new Error('Locked archive changed packaged file inventory.');
  const {stdout}=await exec('tar',['-xOf',archive,'package/npm-shrinkwrap.json'],{timeout:30000,maxBuffer:8*1024*1024});
  const packedLock=JSON.parse(stdout);
  if(JSON.stringify(packedLock)!==JSON.stringify(lock))throw new Error('Packed dependency lock differs.');
  await fs.copyFile(archive,path.join(destination,name),fs.constants.COPYFILE_EXCL);
  console.log(name);
}finally{await fs.rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
