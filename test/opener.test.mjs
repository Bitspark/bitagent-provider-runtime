import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkoutFolder, loadOpener, readOpenerDeclaration } from '../dist/opener.js';

test('opener declaration is validated and loaded through the runtime seam', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'bitagent-provider-runtime-'));
  try {
    mkdirSync(path.join(folder, 'conformance'));
    writeFileSync(path.join(folder, 'conformance', 'opener.json'), JSON.stringify({
      prepare: [[process.execPath, '-e', 'process.exit(0)']],
      module: 'open.mjs',
    }));
    writeFileSync(path.join(folder, 'conformance', 'open.mjs'), 'export default async () => ({ open: async () => ({ ok: true }), end: async () => {} });\n');
    assert.equal(checkoutFolder({ store: folder }), folder);
    assert.deepEqual(readOpenerDeclaration(folder), { prepare: [[process.execPath, '-e', 'process.exit(0)']], module: 'open.mjs' });
    const opened = await loadOpener(folder);
    assert.deepEqual(await opened.open(), { ok: true });
    await opened.end();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
