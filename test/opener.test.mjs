import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkoutFolder, loadOpener, openNestedBundle, openVerifiedBundle, readOpenerDeclaration, OpenedRuns, runPrepare } from '../dist/index.js';

test('opener declaration is validated and loaded through the runtime seam', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-'));
  try {
    mkdirSync(path.join(folder, 'conformance'));
    writeFileSync(path.join(folder, 'conformance', 'opener.json'), JSON.stringify({
      prepare: [[process.execPath, '-e', 'process.exit(0)']],
      module: 'open.mjs',
    }));
    writeFileSync(path.join(folder, 'conformance', 'open.mjs'), 'export default async () => ({ open: async () => ({ ok: true }), end: async () => {} });\n');
    assert.equal(checkoutFolder({ checkout: folder }, 'checkout'), folder);
    assert.deepEqual(readOpenerDeclaration(folder), { prepare: [[process.execPath, '-e', 'process.exit(0)']], module: 'open.mjs' });
    const opened = await loadOpener(folder);
    assert.deepEqual(await opened.open(), { ok: true });
    await opened.end();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('checkout identity is explicit and mismatched pins are refused', () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-'));
  try {
    mkdirSync(path.join(folder, 'conformance'));
    writeFileSync(path.join(folder, 'conformance', 'opener.json'), JSON.stringify({ module: 'open.mjs' }));
    writeFileSync(path.join(folder, 'conformance', 'open.mjs'), 'export default async () => ({ open: async () => ({ ok: true }) });\n');
    execFileSync('git', ['init', '-q'], { cwd: folder, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'provider-runtime-tests@example.invalid'], { cwd: folder, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'provider-runtime-tests'], { cwd: folder, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: folder, stdio: 'ignore' });
    execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: folder, stdio: 'ignore' });
    const head = execFileSync('git', ['-C', folder, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(checkoutFolder({ checkout: folder }, 'checkout', { commit: head }), folder);
    writeFileSync(path.join(folder, 'uncommitted.txt'), 'dirty\n');
    assert.throws(() => checkoutFolder({ checkout: folder }, 'checkout', { commit: head }), /uncommitted changes/);
    assert.throws(() => checkoutFolder({ checkout: folder }, 'checkout', { commit: '0'.repeat(40) }), /expected/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('prepare failures retain the exit status', () => {
  assert.throws(() => runPrepare([process.execPath, '-e', 'process.exit(7)'], process.cwd()), /exit code 7/);
});

test('a selected opener must export a default function', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-'));
  try {
    mkdirSync(path.join(folder, 'conformance'));
    writeFileSync(path.join(folder, 'conformance', 'opener.json'), JSON.stringify({ module: 'open.mjs' }));
    writeFileSync(path.join(folder, 'conformance', 'open.mjs'), 'export const value = 1;\n');
    await assert.rejects(loadOpener(folder), /no default export function/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('OpenedRuns reports an end failure and does not retry it', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-'));
  try {
    mkdirSync(path.join(folder, 'conformance'));
    writeFileSync(path.join(folder, 'conformance', 'opener.json'), JSON.stringify({ module: 'open.mjs' }));
    writeFileSync(path.join(folder, 'conformance', 'open.mjs'), 'export default async () => ({ open: async () => ({ ok: true }), end: async () => { throw new Error("end failed") } });\n');
    const runs = new OpenedRuns();
    await runs.open(folder);
    await assert.rejects(runs.endRun(), /end failed/);
    await runs.endRun();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('Windows npm preparation is invoked through the runtime seam', { skip: process.platform !== 'win32' }, () => {
  runPrepare(['npm', '--version'], process.cwd());
});

test('OpenedRuns caches a checkout and ends it once', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-'));
  try {
    mkdirSync(path.join(folder, 'conformance'));
    writeFileSync(path.join(folder, 'conformance', 'opener.json'), JSON.stringify({ module: 'open.mjs' }));
    writeFileSync(path.join(folder, 'conformance', 'open.mjs'), 'let count = 0; export default async () => ({ open: async () => ({ count: ++count }), end: async () => { globalThis.providerRuntimeEnded = (globalThis.providerRuntimeEnded ?? 0) + 1 } });\n');
    const runs = new OpenedRuns();
    const first = await runs.open(folder);
    const second = await runs.open(folder);
    assert.equal(first, second);
    assert.equal((await first.open()).count, 1);
    await runs.endRun();
    assert.equal(globalThis.providerRuntimeEnded, 1);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('verified bundle opener verifies identity before loading the declared entrypoint', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-bundle-'));
  try {
    writeFileSync(path.join(folder, 'entry.mjs'), 'export default async () => ({ open: async () => ({ ok: true }), end: async () => { globalThis.verifiedBundleEnded = (globalThis.verifiedBundleEnded ?? 0) + 1 } });\n');
    const identity = {
      bundleId: 'bundle-1',
      bundleDigest: `sha256:${'a'.repeat(64)}`,
      lockDigest: `sha256:${'b'.repeat(64)}`,
      manifestDigest: `sha256:${'c'.repeat(64)}`,
    };
    let calls = 0;
    const verify = async (source, request) => {
      calls += 1;
      assert.equal(source.root, path.resolve(folder));
      assert.deepEqual(request, { entrypoint: 'provider', expected: identity });
      return { ...identity, entrypoints: [{ name: 'provider', path: 'entry.mjs', component: 'provider' }] };
    };
    const runs = new OpenedRuns();
    const first = await runs.openBundle({ root: folder }, verify, { entrypoint: 'provider', expected: identity });
    const second = await runs.openBundle({ root: folder }, verify, { entrypoint: 'provider', expected: identity });
    assert.equal(first, second);
    assert.deepEqual(await first.open(), { ok: true });
    assert.equal(calls, 1);
    await runs.endRun();
    assert.equal(globalThis.verifiedBundleEnded, 1);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('verified bundle opener refuses an invalid proof before importing a module', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-bundle-'));
  try {
    writeFileSync(path.join(folder, 'entry.mjs'), 'throw new Error("must not load");\n');
    await assert.rejects(
      openVerifiedBundle({ root: folder }, async () => ({
        bundleId: 'bundle-1',
        bundleDigest: `sha256:${'a'.repeat(64)}`,
        lockDigest: `sha256:${'b'.repeat(64)}`,
        manifestDigest: `sha256:${'c'.repeat(64)}`,
        entrypoints: [{ name: 'provider', path: '../entry.mjs', component: 'provider' }],
      }), { entrypoint: 'provider' }),
      /bundle verification failed.*relative path without traversal/,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('verified bundle opener refuses a proof that does not match the requested identity', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-bundle-'));
  try {
    writeFileSync(path.join(folder, 'entry.mjs'), 'export default async () => ({ open: async () => ({ ok: true }) });\n');
    await assert.rejects(
      openVerifiedBundle({ root: folder }, async () => ({
        bundleId: 'bundle-actual',
        bundleDigest: `sha256:${'a'.repeat(64)}`,
        lockDigest: `sha256:${'b'.repeat(64)}`,
        manifestDigest: `sha256:${'c'.repeat(64)}`,
        entrypoints: [{ name: 'provider', path: 'entry.mjs', component: 'provider' }],
      }), { entrypoint: 'provider', expected: { bundleId: 'bundle-expected' } }),
      /verified bundle bundleId is bundle-actual, expected bundle-expected/,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('nested verified bundle opener passes the child selector and loads the child entrypoint', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-nested-'));
  try {
    mkdirSync(path.join(folder, 'child', 'components'), { recursive: true });
    writeFileSync(path.join(folder, 'child', 'entry.mjs'), 'export default async () => ({ open: async () => ({ child: true }) });\n');
    const identity = {
      bundleId: 'child-bundle',
      bundleDigest: `sha256:${'d'.repeat(64)}`,
      lockDigest: `sha256:${'e'.repeat(64)}`,
      manifestDigest: `sha256:${'f'.repeat(64)}`,
    };
    const verify = async (source, request) => {
      assert.equal(source.root, path.resolve(folder));
      assert.deepEqual(request, { child: 'child', entrypoint: 'provider', expected: identity });
      return { ...identity, entrypoints: [{ name: 'provider', path: 'child/entry.mjs', component: 'child' }] };
    };
    const opened = await openNestedBundle({ root: folder }, verify, { child: 'child', entrypoint: 'provider', expected: identity });
    assert.deepEqual(await opened.open(), { child: true });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('nested verified bundle opener requires a child selector', async () => {
  await assert.rejects(
    openNestedBundle({ root: path.resolve('.') }, async () => { throw new Error('verifier must not run'); }, { entrypoint: 'provider' }),
    /requires a child selector/,
  );
});

test('verified bundle opener refuses a second bundle at a root after a sibling changes', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-bundle-'));
  try {
    const proofFor = (version) => ({
      bundleId: `bundle-${version}`,
      bundleDigest: `sha256:${String(version).repeat(64)}`,
      lockDigest: `sha256:${String(version + 1).repeat(64)}`,
      manifestDigest: `sha256:${String(version + 2).repeat(64)}`,
      entrypoints: [{ name: 'provider', path: 'entry.mjs', component: 'provider' }],
    });
    let version = 1;
    const verify = async () => proofFor(version);
    writeFileSync(path.join(folder, 'lib.mjs'), 'export const version = 1;\n');
    writeFileSync(path.join(folder, 'entry.mjs'), 'import { version } from "./lib.mjs"; export default async () => ({ open: async () => ({ version }) });\n');
    const firstProof = proofFor(1);
    const first = await openVerifiedBundle({ root: folder }, verify, { entrypoint: 'provider', expected: firstProof });
    assert.deepEqual(await first.open(), { version: 1 });

    version = 2;
    writeFileSync(path.join(folder, 'lib.mjs'), 'export const version = 2;\n');
    writeFileSync(path.join(folder, 'entry.mjs'), 'import { version } from "./lib.mjs"; export default async () => ({ open: async () => ({ version }) });\n');
    const secondProof = proofFor(2);
    await assert.rejects(
      openVerifiedBundle({ root: folder }, verify, { entrypoint: 'provider', expected: secondProof }),
      /bundle root is already loaded for .*cannot load/,
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
