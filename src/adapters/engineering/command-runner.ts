import { spawn } from 'node:child_process';
import path from 'node:path';
import type { EngineeringCommandResult } from '../../engineering/types.js';
import { PolicyEngine } from '../../policy.js';
import { buildSafeEnvironment } from '../../security/env-filter.js';
import { ProcessTreeSupervisor } from '../process-tree-supervisor.js';

export class EngineeringCommandRunner {
  private readonly treeSupervisor = new ProcessTreeSupervisor();

  constructor(private readonly policy: PolicyEngine) {}

  async run(program: string, args: string[], cwd: string, timeoutMs?: number, options: { includeRuntimeNode?: boolean } = {}): Promise<EngineeringCommandResult> {
    this.policy.assertEngineeringExecute();
    const started = Date.now();
    const engineeringMax = this.policy.config.engineering?.maxCommandRuntimeMs ?? this.policy.config.process.maxRuntimeMs;
    const limit = Math.min(timeoutMs ?? engineeringMax, engineeringMax);
    const maxOutput = this.policy.config.process.maxOutputBytes;
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      const environment = buildSafeEnvironment(this.policy.config.process.inheritEnv);
      // Chỉ thêm Node đang chạy vào PATH của tiến trình con, không sửa môi trường hệ thống.
      if (options.includeRuntimeNode) environment.PATH = [path.dirname(process.execPath), environment.PATH ?? ''].filter(Boolean).join(path.delimiter);
      let child;
      try {
        child = spawn(program, args, {
          cwd,
          shell: false,
          windowsHide: true,
          detached: this.treeSupervisor.spawnDetached(),
          env: environment
        });
      } catch (error) {
        reject(error);
        return;
      }
      const append = (current: string, chunk: Buffer) => {
        const next = current + chunk.toString('utf8');
        return next.length > maxOutput ? next.slice(next.length - maxOutput) : next;
      };
      child.stdout.on('data', chunk => { stdout = append(stdout, chunk as Buffer); });
      child.stderr.on('data', chunk => { stderr = append(stderr, chunk as Buffer); });
      child.on('error', error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ program, args: [...args], cwd, exitCode: code, stdout, stderr, timedOut, durationMs: Date.now() - started });
      });
      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        void this.treeSupervisor.terminate(child);
      }, limit);
    });
  }
}
