import fs from 'node:fs/promises';
import path from 'node:path';
import type { PolicyEngine } from '../../policy.js';
import type { PathGuard } from '../../security/path-guard.js';
import type { WorktreeManager } from '../../worktree-manager.js';
import { currentWorkSessionId } from '../../security/execution-context.js';
import { IMPLICIT_WORK_SESSION_ID } from '../../work-session.js';
import type { EngineeringCommandRunner } from './command-runner.js';
import type { EngineeringWorkflowContribution, EngineeringWorkflowContributionContext } from './workflow-contribution.js';

type NodeScript = 'build' | 'test';

// Resolve npm's JavaScript entrypoint against the running Node installation.
// Windows npm.cmd and global PATH are not required; never install dependencies.
export async function resolveNpmCli(
  nodeExecutable = process.execPath,
  override = process.env.RWMCP_NPM_CLI
): Promise<string> {
  const bin = path.dirname(await fs.realpath(nodeExecutable));
  const candidates = override
    ? [override]
    : [path.join(bin,'node_modules','npm','bin','npm-cli.js'),
       path.join(bin,'..','lib','node_modules','npm','bin','npm-cli.js')];
  for (const candidate of candidates) {
    if (!path.isAbsolute(candidate) || /[\0\r\n]/.test(candidate)) throw new Error('Configured npm CLI must be an absolute file path.');
    try {
      const real = await fs.realpath(candidate);
      if ((await fs.stat(real)).isFile() && path.basename(real) === 'npm-cli.js') return real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error('Node toolchain npm CLI is unavailable.');
}

export class NodeProjectWorkflow {
  constructor(
    private readonly policy: Pick<PolicyEngine,'assertEngineeringExecute'|'assertWrite'>,
    private readonly paths: Pick<PathGuard,'resolveExisting'>,
    private readonly worktrees: Pick<WorktreeManager,'status'>,
    private readonly runner: Pick<EngineeringCommandRunner,'run'>
  ) {}

  private async plan(ctx: EngineeringWorkflowContributionContext, script: NodeScript) {
    this.policy.assertEngineeringExecute();
    this.policy.assertWrite(ctx.workspace);
    if (Object.keys(ctx.parameters).length) throw new Error('Node workflows accept no runtime parameters.');
    const sessionId = currentWorkSessionId();
    if (sessionId === IMPLICIT_WORK_SESSION_ID) throw new Error('Node workflow requires an explicit isolated Work Session.');
    const tree = await this.worktrees.status(sessionId);
    if (tree.workspace !== ctx.workspace || !tree.worktreePath || tree.worktreePath === tree.repoPath)
      throw new Error('Node workflow requires the caller-owned isolated worktree.');
    const [cwd, actual, original] = await Promise.all([
      this.paths.resolveExisting(ctx.workspace,ctx.projectPath),
      this.paths.resolveExisting(tree.workspace,tree.worktreePath),
      this.paths.resolveExisting(tree.workspace,tree.repoPath)
    ]);
    if (path.relative(cwd,actual) !== '' || path.relative(original,actual) === '')
      throw new Error('Node workflow project does not match the isolated worktree.');
    const readManifest = async (name:string) => {
      const file = await this.paths.resolveExisting(ctx.workspace,path.join(ctx.projectPath,name));
      if (path.relative(path.join(cwd,name),file) !== '') throw new Error('Node manifest path alias is forbidden.');
      const info = await fs.lstat(file);
      if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) throw new Error('Node manifest must be a bounded regular file.');
      return JSON.parse(await fs.readFile(file,'utf8')) as Record<string,unknown>;
    };
    const pkg = await readManifest('package.json');
    await readManifest('package-lock.json');
    const scripts = pkg.scripts as Record<string,unknown>|undefined;
    if (typeof scripts?.[script] !== 'string' || !scripts[script]) throw new Error('Node project has no approved '+script+' script.');
    const npm = await resolveNpmCli();
    return { ready:true, scope:{workspace:ctx.workspace,basePath:ctx.projectPath}, resolved:{cwd,npm,script}, steps:['node.'+script] };
  }

  contributions(): EngineeringWorkflowContribution[] {
    return (['build','test'] as const).map(script => ({
      id:'node.'+script,
      description:'Run the existing package.json '+script+' script in the explicit isolated Work Session. No dependency installation or arbitrary arguments.',
      destructive:true,
      plan:ctx=>this.plan(ctx,script),
      run:async ctx=>{
        const started=Date.now();
        try {
          const {resolved}=await this.plan(ctx,script);
          const result=await this.runner.run(process.execPath,[resolved.npm,'--ignore-scripts','--logs-max=0','--no-update-notifier','run',script],resolved.cwd,undefined,{includeRuntimeNode:true});
          const ok=result.exitCode===0&&!result.timedOut;
          return {status:ok?'succeeded':'failed',steps:[{id:'node.'+script,status:ok?'succeeded':'failed',durationMs:Date.now()-started,result,...(ok?{}:{error:'Node script exited with code '+result.exitCode+'.'})}]};
        }catch(e) {
          return {status:'failed',steps:[{id:'node.'+script,status:'failed',durationMs:Date.now()-started,error:e instanceof Error?e.message:String(e)}]};
        }
      }
    }));
  }
}
