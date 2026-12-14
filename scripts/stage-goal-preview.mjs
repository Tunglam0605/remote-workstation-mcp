// Assemble an isolated Windows preview from the verified installed package.
// No runtime pointers, services, settings, secrets or permission grants are modified.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import ts from 'typescript';

const baseline = '54ece52bf95379f7d4b2ec5ebe3abc8f01be346e';
const source = process.cwd();
const [installedArg, outputArg] = process.argv.slice(2);
if (!installedArg || !outputArg) throw new Error('Usage: node scripts/stage-goal-preview.mjs <installed-package> <new-preview-directory>');
const installed = await fs.realpath(installedArg);
const output = path.resolve(outputArg);
const relative = path.relative(installed, output);
assert.ok(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative), 'Output must not be inside installed runtime');
assert.notEqual(output, source);
const manifest = JSON.parse(await fs.readFile(path.join(installed, 'package.json'), 'utf8'));
assert.equal(manifest.name, 'remote-workstation-mcp');
assert.equal(manifest.version, '0.71.2-dev.20261201', 'Only the verified December 1 base is supported by this preview builder.');
const sha = data => createHash('sha256').update(data).digest('hex');
const normalize = s => s.replace(/\r\n/g, '\n').replace(/\/\/# sourceMappingURL=.*$/gm, '').trim();
const capsNormalize = s => normalize(s).replace(/^export const (SERVER_VERSION|BUILD_CHANNEL) = .*;$/gm, '').trim();
const modules = [
  'capabilities', 'context', 'objective-wave-execution', 'security/request-principal',
  'task-executor', 'task-graph', 'task-workflow-execution', 'tools/core-tools', 'workflow-run-store', 'work-session'
];
const added = ['goal-checkpoint-store', 'goal-plan-contract', 'goal-recovery', 'objective-goal-loop'];
const verified = {};
for (const name of modules) {
  const original = execFileSync('git', ['show', baseline + ':src/' + name + '.ts'], { cwd: source, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const compiled = ts.transpileModule(original, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, sourceMap: true, esModuleInterop: true }, fileName: name + '.ts' }).outputText;
  const live = await fs.readFile(path.join(installed, 'dist', name + '.js'), 'utf8');
  const compare = name === 'capabilities' ? capsNormalize : normalize;
  assert.equal(sha(compare(compiled)), sha(compare(live)), 'Installed baseline mismatch: ' + name);
  verified[name] = sha(live);
}
for (const name of added) {
  try { await fs.access(path.join(installed, 'dist', name + '.js')); throw new Error('Unexpected existing module ' + name); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}
const commit = execFileSync('git', ['rev-parse','HEAD'], {cwd:source,encoding:'utf8'}).trim();
const version = '0.71.2-dev.20261214';
await fs.mkdir(output, { recursive: false });
try {
  for (const name of ['dist','node_modules','assets','scripts','plugins','.agents','config','docs']) {
    await fs.cp(path.join(installed,name),path.join(output,name),{recursive:true,force:false,errorOnExist:true});
  }
  for (const name of ['README.md','CHANGELOG.md','LICENSE','package-lock.json']) {
    await fs.copyFile(path.join(installed,name),path.join(output,name));
  }
  for (const name of [...modules,...added]) {
    let text=await fs.readFile(path.join(source,'dist',name+'.js'),'utf8');
    if(name==='capabilities') text=text.replace(/^export const SERVER_VERSION = .*;$/m,"export const SERVER_VERSION = '"+version+"';");
    const target=path.join(output,'dist',name+'.js');
    await fs.writeFile(target,text);
    // Maps describe compiled source; remove stale ones in the assembled preview.
    await fs.rm(target+'.map',{force:true});
  }
  // Preserve the installed server's unrelated instructions; add only the goal convention.
  const server=path.join(output,'dist','server.js');
  const text=await fs.readFile(server,'utf8');
  const anchor="'AI-vendor-neutral workstation control plane.',";
  assert.ok(text.includes(anchor));
  await fs.writeFile(server,text.replace(anchor,anchor+"\n            'For explicit autonomous Goal prompts, create an owner-scoped Work Session and approved task graph, then call work_goal_start. Use work_goal_status, work_goal_pause and work_goal_resume; never expand approved scope or reset budgets implicitly.',"));
  await fs.rm(server+'.map',{force:true});
  manifest.version=version;
  await fs.writeFile(path.join(output,'package.json'),JSON.stringify(manifest,null,2)+'\n');
  await fs.mkdir(path.join(output,'docs'),{recursive:true});
  await fs.copyFile(path.join(source,'docs','autonomous-goal-loop.md'),path.join(output,'docs','autonomous-goal-loop.md'));
  await fs.copyFile(path.join(source,'scripts','smoke-goal-mcp.mjs'),path.join(output,'scripts','smoke-goal-mcp.mjs'));
  await fs.copyFile(path.join(source,'plugins','remote-workstation','skills','workstation-operator','SKILL.md'),path.join(output,'plugins','remote-workstation','skills','workstation-operator','SKILL.md'));
  const patched={};
  for(const name of [...modules,...added,'server']) patched[name]=sha(await fs.readFile(path.join(output,'dist',name+'.js')));
  await fs.writeFile(path.join(output,'goal-preview-manifest.json'),JSON.stringify({version,baseVersion:'0.71.2-dev.20261201',sourceCommit:commit,baseline,verified,patched,productionActivated:false},null,2)+'\n');
  console.log(JSON.stringify({ok:true,version,output,verifiedBaseModules:modules.length,newModules:added.length,productionActivated:false},null,2));
} catch(error) {
  // Directory is new and exclusively owned by this command.
  await fs.rm(output,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  throw error;
}
