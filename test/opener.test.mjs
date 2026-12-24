import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkoutFolder, loadOpener, openVerifiedBundle, prepareOpener, readOpenerDeclaration, OpenedRuns, runPrepare } from '../dist/index.js';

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

/** A checkout whose prepare and opener log what they are called with. */
function loggingCheckout() {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-'));
  const prepareLog = path.join(folder, 'prepare.log');
  const callLog = path.join(folder, 'calls.log');
  mkdirSync(path.join(folder, 'conformance'));
  writeFileSync(path.join(folder, 'conformance', 'prepare.mjs'), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(prepareLog)}, 'prepare\\n');\n`);
  writeFileSync(path.join(folder, 'conformance', 'opener.json'), JSON.stringify({
    prepare: [[process.execPath, 'conformance/prepare.mjs']],
    module: 'open.mjs',
  }));
  writeFileSync(path.join(folder, 'conformance', 'open.mjs'), `import { appendFileSync } from 'node:fs';
const log = (line) => appendFileSync(${JSON.stringify(callLog)}, line + '\\n');
export default async function (...args) {
  log(JSON.stringify({ call: 'default', count: args.length, ...(args.length > 0 && { input: args[0] }) }));
  return {
    open: async () => ({ ok: true }),
    end: async () => log(JSON.stringify({ call: 'end', ...(args.length > 0 && { input: args[0] }) })),
  };
}
`);
  const lines = (file) => {
    try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
  };
  return {
    folder,
    prepares: () => lines(prepareLog),
    calls: () => lines(callLog).map((line) => JSON.parse(line)),
    clean: () => rmSync(folder, { recursive: true, force: true }),
  };
}

test('loadOpener gives its input to the default export where given and calls it with nothing where not', async () => {
  const log = loggingCheckout();
  try {
    const none = await loadOpener(log.folder);
    const given = { b: 2, a: [1, 'x'] };
    const withInput = await loadOpener(log.folder, given);
    assert.notEqual(none, withInput);
    assert.deepEqual(log.prepares(), ['prepare', 'prepare'], 'each loadOpener prepares its folder');
    assert.deepEqual(log.calls(), [
      { call: 'default', count: 0 },
      { call: 'default', count: 1, input: given },
    ]);
    await none.end?.();
    await withInput.end?.();
  } finally {
    log.clean();
  }
});

test('an input that is no JSON object is refused with one line before prepare or the default export runs', async () => {
  const log = loggingCheckout();
  try {
    const runs = new OpenedRuns();
    for (const bad of [null, [], 'none', 3, true]) {
      for (const attempt of [() => loadOpener(log.folder, bad), () => runs.open(log.folder, bad)]) {
        await assert.rejects(attempt, (error) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message.includes('\n'), false, `one line: ${JSON.stringify(error.message)}`);
          assert.match(error.message, /not a JSON object/);
          return true;
        });
      }
    }
    await runs.endRun();
    assert.deepEqual(log.prepares(), [], 'no prepare ran');
    assert.deepEqual(log.calls(), [], 'no default export ran');
  } finally {
    log.clean();
  }
});

test('OpenedRuns keeps one checkout for each folder and input, prepares once per folder, and opens concurrent inputs together', async () => {
  const log = loggingCheckout();
  try {
    const runs = new OpenedRuns();
    const one = { b: 2, a: { y: 1, x: 0 } };
    const reordered = { a: { x: 0, y: 1 }, b: 2 };
    const first = await runs.open(log.folder, one);
    assert.equal(await runs.open(log.folder, reordered), first, 'the same object in another order of its members is the same');
    assert.deepEqual(log.prepares(), ['prepare']);
    assert.equal(log.calls().filter((c) => c.call === 'default').length, 1);

    const inputOne = { name: 'one' };
    const inputTwo = { name: 'two' };
    const [openedOne, openedTwo] = await Promise.all([runs.open(log.folder, inputOne), runs.open(log.folder, inputTwo)]);
    assert.notEqual(openedOne, first);
    assert.notEqual(openedTwo, first);
    assert.notEqual(openedOne, openedTwo);
    assert.equal(await runs.open(log.folder, inputTwo), openedTwo, 'an input opened concurrently is kept');
    assert.deepEqual(log.prepares(), ['prepare'], 'prepare runs once for the folder, also with two inputs opened at once');
    const defaultInputs = log.calls().filter((c) => c.call === 'default').map((c) => c.input ?? null);
    assert.deepEqual(defaultInputs.slice(0, 1), [one]);
    assert.deepEqual(defaultInputs.slice(1).sort((a, b) => String(a.name).localeCompare(String(b.name))), [inputOne, inputTwo]);

    await runs.endRun();
    assert.equal(log.calls().filter((c) => c.call === 'end').length, 3, 'each opened checkout ends once');
    await runs.endRun();
    assert.equal(log.calls().filter((c) => c.call === 'end').length, 3, 'a second endRun ends nothing again');

    const nextRun = await runs.open(log.folder, inputOne);
    assert.notEqual(nextRun, openedOne, 'a new run opens anew');
    assert.deepEqual(log.prepares(), ['prepare', 'prepare'], 'a new run prepares the folder once again');
    await runs.endRun();
    assert.equal(log.calls().filter((c) => c.call === 'end').length, 4);
  } finally {
    log.clean();
  }
});

test('a verified bundle opener is given its input, kept once for each input, and called with nothing where there is none', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-bundle-'));
  try {
    writeFileSync(path.join(folder, 'entry.mjs'), 'export default async (...args) => ({ open: async () => args });\n');
    const verified = [];
    const verify = async (_source, request) => {
      verified.push(request);
      return {
        bundleId: 'bundle-1',
        bundleDigest: `sha256:${'a'.repeat(64)}`,
        lockDigest: `sha256:${'b'.repeat(64)}`,
        manifestDigest: `sha256:${'c'.repeat(64)}`,
        entrypoints: [{ name: 'provider', path: 'entry.mjs', component: 'provider' }],
      };
    };
    const request = { entrypoint: 'provider' };
    const runs = new OpenedRuns();
    for (const bad of [null, [], 'none', 3, true]) {
      await assert.rejects(openVerifiedBundle({ root: folder }, verify, request, bad), /not a JSON object/);
      await assert.rejects(runs.openBundle({ root: folder }, verify, request, bad), /not a JSON object/);
    }
    assert.equal(verified.length, 0, 'a refused input verifies nothing');

    const none = await runs.openBundle({ root: folder }, verify, request);
    const one = await runs.openBundle({ root: folder }, verify, request, { b: 2, a: 1 });
    const two = await runs.openBundle({ root: folder }, verify, request, { b: 3, a: 1 });
    assert.equal(await runs.openBundle({ root: folder }, verify, request, { a: 1, b: 2 }), one, 'the same object in another order of its members is the same');
    assert.deepEqual(await none.open(), []);
    assert.deepEqual(await one.open(), [{ b: 2, a: 1 }]);
    assert.deepEqual(await two.open(), [{ b: 3, a: 1 }]);
    assert.deepEqual(verified, [{ entrypoint: 'provider', expected: undefined }, { entrypoint: 'provider', expected: undefined }, { entrypoint: 'provider', expected: undefined }]);
    await runs.endRun();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A checkout whose prepare writes a line each time it runs. */
function countedCheckout() {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-'));
  const log = path.join(folder, 'prepared.log');
  mkdirSync(path.join(folder, 'conformance'));
  const declare = (more = {}) => writeFileSync(path.join(folder, 'conformance', 'opener.json'), JSON.stringify({
    prepare: [[process.execPath, '-e', `require('fs').appendFileSync(${JSON.stringify(log)}, 'x')`]], module: 'open.mjs', ...more,
  }));
  declare();
  writeFileSync(path.join(folder, 'conformance', 'open.mjs'), 'export default async (input) => ({ open: async () => ({ input }) });\n');
  return { folder, declare, times: () => { try { return readFileSync(log, 'utf8').length; } catch { return 0; } } };
}

test('several processes open one checkout at once after one preparation', async () => {
  const { folder, times } = countedCheckout();
  try {
    const prepared = await prepareOpener(folder);
    assert.equal(times(), 1);
    const program = `import { loadOpener, OpenedRuns } from ${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)};
const prepared = JSON.parse(process.argv[1]);
const runs = new OpenedRuns();
runs.take(prepared);
const opened = [await runs.open(prepared.folder, { n: 1 }), await runs.open(prepared.folder, { n: 2 }), await loadOpener(prepared.folder, { n: 3 }, prepared)];
console.log(JSON.stringify(await Promise.all(opened.map((one) => one.open()))));
`;
    const said = await Promise.all([1, 2, 3].map(() => new Promise((resolve, reject) => {
      execFile(process.execPath, ['--input-type=module', '-e', program, JSON.stringify(prepared)], (error, out) => (error ? reject(error) : resolve(JSON.parse(out))));
    })));
    for (const one of said) assert.deepEqual(one, [{ input: { n: 1 } }, { input: { n: 2 } }, { input: { n: 3 } }]);
    assert.equal(times(), 1, 'no process prepared it again');
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('OpenedRuns prepares a folder once with its opens, and again in the next run, also where the preparation was taken', async () => {
  const { folder, times } = countedCheckout();
  try {
    const runs = new OpenedRuns();
    const [prepared] = await Promise.all([runs.prepare(folder), runs.open(folder)]);
    assert.equal(times(), 1);
    await runs.endRun();
    runs.take(prepared);
    await runs.open(folder);
    assert.equal(times(), 1);
    await runs.endRun();
    await runs.open(folder);
    assert.equal(times(), 2);
    await runs.endRun();
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('a preparation of another folder, or by another declaration, is refused', async () => {
  const one = countedCheckout(), other = countedCheckout();
  try {
    const prepared = await prepareOpener(one.folder);
    await assert.rejects(loadOpener(other.folder, undefined, prepared), /the preparation handed on is of/);
    one.declare({ module: 'another.mjs' });
    await assert.rejects(loadOpener(one.folder, undefined, prepared), /is not the one it was prepared by/);
    assert.throws(() => new OpenedRuns().take(prepared), /is not the one it was prepared by/);
    assert.deepEqual([one.times(), other.times()], [1, 0]);
  } finally { for (const { folder } of [one, other]) rmSync(folder, { recursive: true, force: true }); }
});
