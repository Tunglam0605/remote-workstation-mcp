import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const repo = fileURLToPath(new URL('..', import.meta.url));
const read = (relative: string) => readFileSync(path.join(repo, relative), 'utf8');
type Job = {
  'runs-on'?: string;
  strategy?: { matrix?: { os?: string[] } };
  steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
};
const workflow = (name: string) => YAML.parse(read('.github/workflows/' + name)) as {
  jobs: Record<string, Job>;
};

test('active CI qualifies both platforms and retains Windows lifecycle gates', () => {
  const ci = workflow('ci.yml');
  const win = ci.jobs['build-test-windows'];
  const linux = ci.jobs['build-test-ubuntu'];
  const direct = ci.jobs['direct-goal-acceptance'];
  assert.equal(win['runs-on'], 'windows-latest');
  assert.equal(linux['runs-on'], 'ubuntu-latest');
  assert.deepEqual(direct.strategy?.matrix?.os, ['windows-latest', 'ubuntu-latest']);
  for (const job of [win, linux]) {
    const steps = job.steps ?? [];
    for (const command of ['npm test', 'npm run build', 'npm run security:scan', 'npm run architecture:check', 'npm run supply-chain:validate']) {
      assert.ok(steps.some(s => s.run === command), command);
    }
    assert.ok(steps.some(s => s.run === 'npm audit --omit=dev --audit-level=high'));
    assert.ok(steps.some(s => s.name === 'Generate CycloneDX SBOM'));
  }
  assert.ok(win.steps?.some(s => s.name === 'Smoke-test packed Windows engineering runtime'));
  assert.ok(win.steps?.some(s => s.name === 'PTY/ConPTY lifecycle soak'));
  assert.ok(linux.steps?.some(s => s.name === 'Direct Goal compiler integration (GNU Make/GCC)'));
  assert.ok(direct.steps?.some(s => s.env?.DIRECT_TEST_BUILD_PROVIDER === 'node' && s.run === 'node scripts/smoke-direct-goal-mcp.mjs'));
});

test('canonical publisher remains Windows-only pending Linux release qualification', () => {
  const release = workflow('release.yml');
  const request = workflow('release-request.yml');
  assert.equal(release.jobs.release['runs-on'], 'windows-latest');
  assert.equal(request.jobs['create-tag']['runs-on'], 'windows-latest');
  const steps = release.jobs.release.steps ?? [];
  const combined = steps.map(s => s.run ?? '').join('\n');
  assert.doesNotMatch(combined, /install-linux[.]sh/);
  assert.match(combined, /install-windows[.]ps1/);
  assert.match(combined, /install-windows[.]cmd/);
  assert.ok(steps.some(s => s.name === 'Smoke-test packed Windows release'));
  assert.match(combined, /smoke-package-windows[.]ps1/);
});

test('historical Ubuntu release stays immutable under active cross-platform policy', () => {
  const policy = read('docs/PLATFORM_SUPPORT_POLICY.md');
  const charter = read('docs/PROJECT_CHARTER.md');
  assert.match(charter, /Windows and Ubuntu are active product-development targets/);
  assert.match(charter, /PLATFORM_SUPPORT_POLICY[.]md/);
  assert.match(policy, /v0[.]66[.]0/);
  assert.match(policy, /RWMCP_VERSION=0[.]66[.]0/);
  assert.match(policy, /Ubuntu Vision PC/);
  assert.match(policy, /External SSD Ubuntu PC/);
  assert.match(policy, /immutable/i);
  assert.match(policy, /canonical publisher remains Windows-only until Linux/);
});
