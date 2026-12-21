import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { VerifiedBundle } from "../src/bundle.js";

const fixturePath = fileURLToPath(
  import.meta.resolve(
    "@bitspark/bitagent-composition-interface/fixtures/valid/valid-verified-bundle.json",
  ),
);

const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as VerifiedBundle;

test("verified bundle types accept the shared contract fixture", () => {
  assert.equal(fixture.bundleId, "fixture-bundle");
  assert.match(fixture.bundleDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(fixture.lockDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(fixture.manifestDigest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(fixture.entrypoints, []);
});
