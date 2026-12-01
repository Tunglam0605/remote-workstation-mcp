import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { PolicyEngine } from '../src/policy.js';
import { PathGuard } from '../src/security/path-guard.js';
import { ProjectBundleAdapter } from '../src/adapters/engineering/project-bundle.js';
import { DataPlaneAdapter } from '../src/adapters/data-plane.js';
import type { PolicyConfig } from '../src/model.js';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rwmcp-bundle-'));
  for (const dir of ['source/project/Core', 'source/out', 'dest/in', 'dest/build']) await fs.mkdir(path.join(root, dir), { recursive: true });
  const config: PolicyConfig = {
    version: 1, mode: 'workspace',
    workspaces: ['source', 'dest'].map(id => ({ id, root: path.join(root, id), readOnly: false })),
    filesystem: { maxReadBytes: 1048576, maxWriteBytes: 1048576 },
    process: { allowExecutables: [], inheritEnv: ['PATH'], maxOutputBytes: 262144, maxRuntimeMs: 600000 },
    engineering: { enabled: false, maxCommandRuntimeMs: 600000, allowHardwareMutationInWorkspace: false, allowSerialWriteInWorkspace: false }
  };
  const policy = new PolicyEngine(config), paths = new PathGuard(policy);
  return { root, adapter: new ProjectBundleAdapter(policy, paths), plane: new DataPlaneAdapter(policy, paths, { bindAddress: '127.0.0.1', allowLoopbackForTests: true }) };
}

test('project ZIP transfers via existing data plane and extracts to a new build directory', async () => {
  const f = await fixture();
  try {
    const src = path.join(f.root, 'source/project');
    await fs.writeFile(path.join(src, 'Core/main.c'), 'int main(void) { return 0; }');
    await fs.writeFile(path.join(src, 'main.uvprojx'), '<Project/>');
    await fs.mkdir(path.join(src, '.git'));
    await fs.writeFile(path.join(src, '.git/config'), 'not included');
    const pack = await f.adapter.pack({ workspace: 'source', projectPath: 'project', parameters: { file: 'out/project.zip' } });
    assert.equal(pack.files, 2);
    const auth = { grantId: 'test', sourceNodeId: 'dev_source', destinationNodeId: 'dev_dest', sourceWorkspace: 'source', destinationWorkspace: 'dest', sourcePath: pack.file, destinationBasePath: 'in', destinationFileName: 'project.zip', size: pack.size, sha256: pack.sha256, transport: 'direct' as const };
    const offer = await f.plane.createReceiveOffer({ workspace: 'dest', basePath: 'in', fileName: 'project.zip', expectedSize: pack.size, expectedSha256: pack.sha256, authorization: auth });
    const receipt = await f.plane.push({ workspace: 'source', basePath: '.', file: pack.file, endpoint: offer.endpoint, ticket: offer.ticket, expectedSize: pack.size, expectedSha256: pack.sha256, authorization: auth });
    const context = { workspace: 'dest', projectPath: 'build', parameters: { file: 'in/' + receipt.accepted.verifiedPath, destinationFileName: 'job-1', expectedSize: pack.size, expectedSha256: pack.sha256 } };
    const result = await f.adapter.unpack(context);
    assert.equal(result.files, 2);
    assert.equal(await fs.readFile(path.join(f.root, 'dest/build/job-1/Core/main.c'), 'utf8'), 'int main(void) { return 0; }');
    await assert.rejects(f.adapter.unpack(context), /already exists/);
    await assert.rejects(f.adapter.pack({ workspace: 'source', projectPath: 'project', parameters: { file: 'out/project.zip' } }), /already exists/);
    await assert.rejects(fs.stat(path.join(f.root, 'dest/build/job-1/.git')), /ENOENT/);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});

test('rejects unsafe archive paths, collisions, wrong digest and nested output', async () => {
  const f = await fixture();
  try {
    for (const [i, entries] of [
      { '../escape.c': new Uint8Array([1]) },
      { 'A.c': new Uint8Array([1]), 'a.c': new Uint8Array([2]) },
      { 'CON.txt': new Uint8Array([1]) },
      { 'dir\\evil.c': new Uint8Array([1]) },
      { 'A/x.c': new Uint8Array([1]), 'a/y.c': new Uint8Array([2]) }
    ].entries()) {
      const archive = zipSync(entries);
      const file = 'in/unsafe-' + i + '.zip';
      await fs.writeFile(path.join(f.root, 'dest', file), archive);
      await assert.rejects(f.adapter.unpack({ workspace: 'dest', projectPath: 'build', parameters: { file, destinationFileName: 'job-' + i, expectedSize: archive.length, expectedSha256: createHash('sha256').update(archive).digest('hex') } }));
      await assert.rejects(fs.stat(path.join(f.root, 'dest/build/job-' + i)), /ENOENT/);
    }
    const archive = zipSync({ 'main.c': new Uint8Array([1]) });
    await fs.writeFile(path.join(f.root, 'dest/in/good.zip'), archive);
    await assert.rejects(f.adapter.unpack({ workspace: 'dest', projectPath: 'build', parameters: { file: 'in/good.zip', destinationFileName: 'job', expectedSize: archive.length, expectedSha256: '0'.repeat(64) } }), /integrity/);
    await assert.rejects(f.adapter.pack({ workspace: 'source', projectPath: 'project', parameters: { file: 'project/self.zip' } }), /outside/);
  } finally { await fs.rm(f.root, { recursive: true, force: true }); }
});
