import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openerInputOf } from './opener-input.js';
import type { Opened } from './opener.js';

export type Sha256Digest = `sha256:${string}`;

export type BundleSource = {
  /** Absolute directory containing the materialized, already verified bundle. */
  root: string;
};

export type BundleIdentity = {
  bundleId: string;
  /** Digest of the sealed bundle archive recorded by the composition result. */
  bundleDigest: Sha256Digest;
  lockDigest: Sha256Digest;
  manifestDigest: Sha256Digest;
};

export type BundleEntrypoint = {
  name: string;
  /** Path relative to the bundle root, as declared by the manifest. */
  path: string;
  component: string;
};

export type BundleExpectation = Partial<BundleIdentity>;

export type BundleOpenRequest = {
  entrypoint: string;
  expected?: BundleExpectation;
};

export type VerifiedBundle = BundleIdentity & {
  entrypoints: readonly BundleEntrypoint[];
};

/**
 * Composition implements this verifier. It validates the archive, manifest,
 * file hashes, limits, and extraction before returning this proof to the
 * runtime. The runtime invokes it before loading any candidate module.
 */
export type BundleVerifier = (
  source: BundleSource,
  request: BundleOpenRequest,
) => Promise<VerifiedBundle> | VerifiedBundle;

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const bundleRoots = new Map<string, Sha256Digest>();
const oneLine = (error: unknown): string => {
  const text = error instanceof Error ? (error.message || error.name || String(error)) : String(error);
  return text.split(/\r?\n/, 1)[0];
};

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`verified bundle ${field} must be a non-empty string`);
  return value;
}

function digest(value: unknown, field: string): Sha256Digest {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw new Error(`verified bundle ${field} must be a lowercase sha256 digest`);
  return value as Sha256Digest;
}

function safeRelativePath(value: unknown, field: string): string {
  const relative = text(value, field);
  if (
    relative.includes('\0') ||
    /^[A-Za-z]:[\\/]/.test(relative) ||
    relative.startsWith('/') ||
    relative.startsWith('\\') ||
    relative.split(/[\\/]+/).includes('..')
  ) {
    throw new Error(`verified bundle ${field} must be a relative path without traversal`);
  }
  return relative;
}

function bundleRoot(source: BundleSource): string {
  if (source === null || typeof source !== 'object') throw new Error('bundle source must be an object');
  const rootValue = (source as { root?: unknown }).root;
  if (typeof rootValue !== 'string' || !path.isAbsolute(rootValue)) throw new Error(`bundle source root is not an absolute path: ${JSON.stringify(rootValue)}`);
  const root = path.resolve(rootValue);
  let directory = false;
  try { directory = statSync(root).isDirectory(); } catch { /* report the same stable boundary error below */ }
  if (!directory) throw new Error(`bundle source root is not a folder: ${root}`);
  return realpathSync(root);
}

function sameIdentity(proof: VerifiedBundle, expected: BundleExpectation | undefined): void {
  if (expected === undefined) return;
  for (const key of ['bundleId', 'bundleDigest', 'lockDigest', 'manifestDigest'] as const) {
    if (expected[key] !== undefined && proof[key] !== expected[key]) {
      throw new Error(`verified bundle ${key} is ${proof[key]}, expected ${expected[key]}`);
    }
  }
}

function validateProof(value: unknown): VerifiedBundle {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('bundle verifier did not return a proof object');
  const proof = value as Partial<VerifiedBundle>;
  const bundleId = text(proof.bundleId, 'bundleId');
  const bundleDigest = digest(proof.bundleDigest, 'bundleDigest');
  const lockDigest = digest(proof.lockDigest, 'lockDigest');
  const manifestDigest = digest(proof.manifestDigest, 'manifestDigest');
  if (!Array.isArray(proof.entrypoints) || proof.entrypoints.length === 0) throw new Error('verified bundle must declare at least one entrypoint');
  const names = new Set<string>();
  const entrypoints = proof.entrypoints.map((candidate, index) => {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error(`verified bundle entrypoint ${index} is not an object`);
    const item = candidate as Partial<BundleEntrypoint>;
    const name = text(item.name, `entrypoints[${index}].name`);
    if (names.has(name)) throw new Error(`verified bundle has duplicate entrypoint ${name}`);
    names.add(name);
    return {
      name,
      path: safeRelativePath(item.path, `entrypoints[${index}].path`),
      component: text(item.component, `entrypoints[${index}].component`),
    };
  });
  return { bundleId, bundleDigest, lockDigest, manifestDigest, entrypoints };
}

function entrypointFile(root: string, entrypoint: BundleEntrypoint): string {
  const candidate = path.resolve(root, entrypoint.path);
  const lexical = path.relative(root, candidate);
  if (lexical === '' || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) {
    throw new Error(`verified bundle entrypoint ${entrypoint.name} escapes the bundle root`);
  }
  let file: string;
  try { file = realpathSync(candidate); } catch (error) { throw new Error(`verified bundle entrypoint ${entrypoint.name} could not be resolved: ${oneLine(error)}`); }
  const actual = path.relative(root, file);
  if (actual === '' || actual.startsWith(`..${path.sep}`) || path.isAbsolute(actual)) {
    throw new Error(`verified bundle entrypoint ${entrypoint.name} resolves outside the bundle root`);
  }
  try {
    if (!statSync(file).isFile()) throw new Error('is not a file');
  } catch (error) {
    throw new Error(`verified bundle entrypoint ${entrypoint.name} is not a regular file: ${oneLine(error)}`);
  }
  return file;
}

/**
 * Opens one entrypoint after the composition-owned verifier returns its proof, calling its default export with `input`
 * where it is given and with nothing where it is not. The verifier is not told the input: it is no part of the bundle.
 */
export async function openVerifiedBundle<TAccount = unknown>(
  source: BundleSource,
  verify: BundleVerifier,
  request: BundleOpenRequest,
  input?: Record<string, unknown>,
): Promise<Opened<TAccount>> {
  const given = openerInputOf(input);
  const root = bundleRoot(source);
  if (typeof verify !== 'function') throw new Error('bundle verifier must be a function');
  const entrypointName = text(request?.entrypoint, 'entrypoint');
  let proof: VerifiedBundle;
  try { proof = validateProof(await verify({ root }, { entrypoint: entrypointName, expected: request.expected })); }
  catch (error) { throw new Error(`bundle verification failed: ${oneLine(error)}`); }
  sameIdentity(proof, request.expected);
  const entrypoint = proof.entrypoints.find((candidate) => candidate.name === entrypointName);
  if (entrypoint === undefined) throw new Error(`verified bundle has no entrypoint named ${entrypointName}`);
  const modulePath = entrypointFile(root, entrypoint);
  const loadedDigest = bundleRoots.get(root);
  if (loadedDigest !== undefined && loadedDigest !== proof.bundleDigest) {
    throw new Error(`verified bundle root is already loaded for ${loadedDigest}, cannot load ${proof.bundleDigest}`);
  }
  bundleRoots.set(root, proof.bundleDigest);
  let imported: unknown;
  try {
    // The same materialized path can be reused for a later verified bundle.
    // Include the sealed identity in the URL so Node does not return the
    // previous bundle's module from its ESM cache.
    const moduleUrl = pathToFileURL(modulePath);
    moduleUrl.searchParams.set('bundle', proof.bundleDigest);
    imported = await import(moduleUrl.href);
  }
  catch (error) { throw new Error(`verified bundle entrypoint ${entrypointName} could not be loaded: ${oneLine(error)}`); }
  const opener = imported as { default?: unknown };
  if (typeof opener.default !== 'function') throw new Error(`verified bundle entrypoint ${entrypointName} has no default export function`);
  const opened = await (given === undefined
    ? (opener.default as () => Promise<unknown>)()
    : (opener.default as (input: Record<string, unknown>) => Promise<unknown>)(given));
  if (opened === null || typeof opened !== 'object' || typeof (opened as { open?: unknown }).open !== 'function') {
    throw new Error(`verified bundle entrypoint ${entrypointName} did not answer { open, end? }`);
  }
  if ((opened as { end?: unknown }).end !== undefined && typeof (opened as { end?: unknown }).end !== 'function') {
    throw new Error(`verified bundle entrypoint ${entrypointName}: end is not a function`);
  }
  return opened as Opened<TAccount>;
}
