import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { zipSync, Unzip, UnzipInflate } from 'fflate';
import type { PolicyEngine } from '../../policy.js';
import type { PathGuard } from '../../security/path-guard.js';
import type { EngineeringWorkflowContribution, EngineeringWorkflowContributionContext } from './workflow-contribution.js';

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ARCHIVE = MAX_BYTES + 8 * 1024 * 1024;
const MAX_FILES = 10000;
const EXCLUDED = new Set(['.git', '.rwmcp', '__pycache__']);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function portable(value: string): string {
  if (value.length > 240 || value.includes('\\') || value.includes('\0')) throw new Error('Invalid portable path.');
  for (const part of value.split('/')) {
    if (!part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f]/.test(part) ||
        /[ .]$/.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ||
        part.toLowerCase() === '__proto__' || part.toLowerCase() === 'constructor' || part.toLowerCase() === 'prototype') {
      throw new Error('Invalid portable path: ' + value);
    }
  }
  return value;
}

function registerPath(name: string, files: Set<string>, dirs: Map<string, string>): void {
  const key = name.normalize('NFC').toLowerCase();
  if (files.has(key) || dirs.has(key)) throw new Error('Duplicate or conflicting bundle path: ' + name);
  const parts = name.split('/');
  for (let i = 1; i < parts.length; i++) {
    const p = parts.slice(0, i).join('/');
    const k = p.normalize('NFC').toLowerCase();
    if (files.has(k) || (dirs.has(k) && dirs.get(k) !== p)) throw new Error('Conflicting bundle directory: ' + p);
    dirs.set(k, p);
  }
  files.add(key);
}

async function absent(target: string) {
  try { await fs.lstat(target); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  throw new Error('Destination already exists; use a new name.');
}

function param(ctx: EngineeringWorkflowContributionContext, name: string) {
  const value = ctx.parameters[name];
  if (typeof value !== 'string' || !value) throw new Error('Missing parameter: ' + name);
  return value;
}

export class ProjectBundleAdapter {
  constructor(private readonly policy: PolicyEngine, private readonly paths: PathGuard) {}

  async planPack(ctx: EngineeringWorkflowContributionContext) {
    this.policy.assertWrite(ctx.workspace);
    const file = portable(param(ctx, 'file'));
    if (!file.toLowerCase().endsWith('.zip')) throw new Error('Bundle must use .zip.');
    const root = await this.paths.resolveExisting(ctx.workspace, ctx.projectPath);
    if (!(await fs.stat(root)).isDirectory()) throw new Error('Source must be a directory.');
    const output = await this.paths.resolveForWrite(ctx.workspace, file);
    const rel = path.relative(root, output);
    if (!rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))) {
      throw new Error('Bundle output must be outside the source directory.');
    }
    await absent(output);
    return { file, root, output, maxBytes: MAX_BYTES, maxFiles: MAX_FILES };
  }

  async pack(ctx: EngineeringWorkflowContributionContext) {
    const plan = await this.planPack(ctx);
    const entries: Record<string, Uint8Array> = Object.create(null);
    const files = new Set<string>(), dirs = new Map<string, string>();
    let total = 0;
    async function walk(dir: string, prefix = ''): Promise<void> {
      for (const item of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        if (EXCLUDED.has(item.name.toLowerCase()) || /\.uvguix\./i.test(item.name)) continue;
        const name = portable(prefix + item.name);
        const full = path.join(dir, item.name);
        if (item.isSymbolicLink()) throw new Error('Symlinks are not supported: ' + name);
        if (item.isDirectory()) { await walk(full, name + '/'); continue; }
        if (!item.isFile()) throw new Error('Non-regular file: ' + name);
        registerPath(name, files, dirs);
        if (files.size > MAX_FILES) throw new Error('Bundle file count exceeds limit.');
        const before = await fs.lstat(full);
        if (!before.isFile() || before.size + total > MAX_BYTES) throw new Error('Bundle exceeds size limit or file changed.');
        const data = await fs.readFile(full);
        const after = await fs.lstat(full);
        if (!after.isFile() || before.ino !== after.ino || before.size !== data.length ||
            before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Source changed during snapshot: ' + name);
        total += data.length;
        if (total > MAX_BYTES) throw new Error('Bundle exceeds size limit.');
        entries[name] = data;
      }
    }
    await walk(plan.root);
    if (!files.size) throw new Error('Empty project bundle.');
    const archive = zipSync(entries, { level: 1 });
    if (archive.length > MAX_ARCHIVE) throw new Error('Archive exceeds size limit.');
    const handle = await fs.open(plan.output, 'wx', 0o600);
    try { await handle.writeFile(archive); await handle.sync(); }
    catch (e) { await handle.close(); await fs.unlink(plan.output); throw e; }
    await handle.close();
    return { file: plan.file, size: archive.length, sha256: sha(archive), files: files.size, uncompressedBytes: total };
  }

  async planUnpack(ctx: EngineeringWorkflowContributionContext) {
    this.policy.assertWrite(ctx.workspace);
    const file = portable(param(ctx, 'file'));
    const folder = portable(param(ctx, 'destinationFileName'));
    if (folder.includes('/')) throw new Error('Destination must be a single new directory name.');
    const expectedSha256 = param(ctx, 'expectedSha256').toLowerCase();
    const expectedSize = ctx.parameters.expectedSize;
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || typeof expectedSize !== 'number' ||
        !Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > MAX_ARCHIVE) throw new Error('Invalid archive size or SHA-256.');
    const archive = await this.paths.resolveExisting(ctx.workspace, file);
    const info = await fs.stat(archive);
    if (!info.isFile() || info.size !== expectedSize) throw new Error('Archive size mismatch.');
    const parent = await this.paths.resolveExisting(ctx.workspace, ctx.projectPath);
    if (!(await fs.stat(parent)).isDirectory()) throw new Error('Destination parent must be a directory.');
    const destination = await this.paths.resolveForWrite(ctx.workspace, path.join(ctx.projectPath, folder));
    await absent(destination);
    return { archive, destination, expectedSha256, expectedSize, folder };
  }

  async unpack(ctx: EngineeringWorkflowContributionContext) {
    const plan = await this.planUnpack(ctx);
    const archive = await fs.readFile(plan.archive);
    if (archive.length !== plan.expectedSize || sha(archive) !== plan.expectedSha256) throw new Error('Archive integrity mismatch.');
    const entries = new Map<string, Buffer[]>();
    const files = new Set<string>(), dirs = new Map<string, string>();
    let total = 0, completed = 0;
    const unzip = new Unzip(file => {
      const name = portable(file.name);
      if (name.split('/').some(p => EXCLUDED.has(p.toLowerCase()))) throw new Error('Reserved bundle path.');
      registerPath(name, files, dirs);
      if (files.size > MAX_FILES) throw new Error('Bundle file count exceeds limit.');
      const chunks: Buffer[] = [];
      entries.set(name, chunks);
      file.ondata = (err, chunk, final) => {
        if (err) throw err;
        total += chunk.length;
        if (total > MAX_BYTES) throw new Error('Expanded archive exceeds size limit.');
        chunks.push(Buffer.from(chunk));
        if (final) completed++;
      };
      file.start();
    });
    unzip.register(UnzipInflate);
    for (let offset = 0; offset < archive.length; offset += 16384) {
      const end = Math.min(archive.length, offset + 16384);
      unzip.push(archive.subarray(offset, end), end === archive.length);
    }
    if (!files.size || completed !== files.size) throw new Error('Incomplete or empty archive.');
    // Reserve an isolated directory; never replace an existing project.
    await fs.mkdir(plan.destination, { mode: 0o700 });
    try {
      for (const [name, chunks] of entries) {
        const target = path.join(plan.destination, ...name.split('/'));
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, Buffer.concat(chunks), { flag: 'wx', mode: 0o600 });
      }
    } catch (e) {
      await fs.rm(plan.destination, { recursive: true, force: true });
      throw e;
    }
    return { projectPath: path.posix.join(ctx.projectPath.replaceAll('\\', '/'), plan.folder), sha256: plan.expectedSha256, files: files.size, uncompressedBytes: total };
  }

  contributions(): EngineeringWorkflowContribution[] {
    return (['pack', 'unpack'] as const).map(action => ({
      id: 'platform.project_bundle_' + action,
      description: action === 'pack' ? 'Create a bounded portable ZIP snapshot in a new workspace file.' : 'Verify a bundle by SHA-256 and extract into a new isolated workspace directory.',
      destructive: true,
      plan: async ctx => {
        const resolved = action === 'pack' ? await this.planPack(ctx) : await this.planUnpack(ctx);
        return { ready: true, scope: { workspace: ctx.workspace, basePath: ctx.projectPath }, resolved, steps: ['bundle.' + action] };
      },
      run: async ctx => {
        const started = Date.now();
        try {
          const value = action === 'pack' ? await this.pack(ctx) : await this.unpack(ctx);
          return { status: 'succeeded', steps: [{ id: 'bundle.' + action, status: 'succeeded', durationMs: Date.now() - started, result: value }], outputs: { bundle: value } };
        } catch (e) {
          return { status: 'failed', steps: [{ id: 'bundle.' + action, status: 'failed', durationMs: Date.now() - started, error: e instanceof Error ? e.message : String(e) }] };
        }
      }
    }));
  }
}
