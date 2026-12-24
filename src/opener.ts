import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonical, openerInputOf } from './opener-input.js';
import { openVerifiedBundle, type BundleOpenRequest, type BundleSource, type BundleVerifier } from './bundle.js';

export type OpenerDeclaration = { prepare: string[][]; module: string };
/** What preparing a checkout answers: plain JSON, so that it can be handed to another process of the same run. */
export type PreparedOpener = OpenerDeclaration & { folder: string };
export type Opened<TAccount = unknown> = { open: (...args: any[]) => Promise<TAccount>; end?: () => Promise<void> | void };
export type CheckoutIdentity = { commit?: string };

type RawDeclaration = { prepare?: unknown; module?: unknown };
const oneLine = (error: unknown): string => {
  const text = error instanceof Error ? (error.message || error.name || String(error)) : String(error);
  return text.split(/\r?\n/, 1)[0];
};

/** Resolves a selected checkout from the caller-named runtime input field. */
export function checkoutFolder(input: Record<string, unknown>, field: string, identity?: CheckoutIdentity): string {
  const given = input[field];
  if (typeof given !== 'string' || !path.isAbsolute(given)) {
    throw new Error(`the ${field} is not an absolute path: ${JSON.stringify(given)}`);
  }
  const folder = path.resolve(given);
  let isFolder = false;
  try { isFolder = statSync(folder).isDirectory(); } catch { /* absent or unreadable */ }
  if (!isFolder) throw new Error(`the ${field} is not a folder: ${folder}`);
  const opener = path.join(folder, 'conformance', 'opener.json');
  if (!existsSync(opener)) throw new Error(`the selected checkout has no conformance/opener.json: ${opener}`);
  if (identity?.commit !== undefined) {
    if (!/^[0-9a-f]{40}$/i.test(identity.commit)) throw new Error(`the expected checkout commit is not a full SHA-1: ${identity.commit}`);
    let actual: string;
    try {
      actual = execFileSync('git', ['-C', folder, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch (error) {
      throw new Error(`the selected checkout commit could not be read: ${oneLine(error)}`);
    }
    if (actual !== identity.commit.toLowerCase()) {
      throw new Error(`the selected checkout is at ${actual || 'an unknown commit'}, expected ${identity.commit.toLowerCase()}`);
    }
    let changes: string;
    try {
      changes = execFileSync('git', ['-C', folder, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch (error) {
      throw new Error(`the selected checkout status could not be read: ${oneLine(error)}`);
    }
    if (changes !== '') throw new Error(`the selected checkout at ${actual} has uncommitted changes`);
  }
  return folder;
}

export function readOpenerDeclaration(folder: string): OpenerDeclaration {
  const openerPath = path.join(folder, 'conformance', 'opener.json');
  let text: string;
  try { text = readFileSync(openerPath, 'utf8'); }
  catch (error) {
    if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`the selected checkout has no conformance/opener.json: ${openerPath}`);
    throw new Error(`conformance/opener.json could not be read: ${oneLine(error)}`);
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (error) { throw new Error(`conformance/opener.json is not JSON: ${oneLine(error)}`); }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('conformance/opener.json is not one JSON object.');
  const fields = raw as RawDeclaration;
  const prepare = fields.prepare ?? [];
  if (!Array.isArray(prepare)) throw new Error('conformance/opener.json: prepare is a list of argv lists.');
  for (const argv of prepare) {
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((part) => typeof part !== 'string')) {
      throw new Error(`conformance/opener.json: prepare entry ${JSON.stringify(argv)} is not an argv list of strings.`);
    }
  }
  if (typeof fields.module !== 'string' || fields.module === '') throw new Error('conformance/opener.json: module is a file name beside opener.json.');
  return { prepare: prepare as string[][], module: fields.module };
}

function npmCliPath(env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const pathValue = env.Path ?? env.PATH ?? '';
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, 'npm.cmd');
    if (!existsSync(candidate)) continue;
    const cli = path.join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(cli)) return cli;
  }
  return undefined;
}

export function runPrepare(argv: string[], folder: string, env: NodeJS.ProcessEnv = process.env): void {
  const npmCli = argv[0] === 'npm' ? npmCliPath(env) : undefined;
  if (process.platform === 'win32' && argv[0] === 'npm' && npmCli === undefined) {
    throw new Error('prepare command ["npm", ...] could not run: npm-cli.js was not found beside npm.cmd on PATH');
  }
  const command = npmCli === undefined ? argv[0]! : process.execPath;
  const commandArgs = npmCli === undefined ? argv.slice(1) : [npmCli, ...argv.slice(1)];
  const result = spawnSync(command, commandArgs, {
    cwd: folder,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw new Error(`prepare command ${JSON.stringify(argv)} could not run: ${result.error.message}`);
  if (result.status !== 0) {
    const lines = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.split(/\r?\n/).filter((line) => line.trim() !== '');
    const tail = lines.slice(-20).join('\n');
    const why = result.signal !== null ? `signal ${result.signal}` : `exit code ${result.status}`;
    throw new Error(`prepare command ${JSON.stringify(argv)} failed with ${why}${tail ? `:\n${tail}` : ''}`);
  }
}

/**
 * Reads the declaration and runs every prepare argv, once for this call. Whoever starts several openers of one checkout
 * calls it once and hands the answer to each: `loadOpener(folder, input, prepared)`, or `OpenedRuns.take(prepared)`.
 */
export async function prepareOpener(folder: string): Promise<PreparedOpener> {
  const declaration = readOpenerDeclaration(folder);
  for (const argv of declaration.prepare) runPrepare(argv, folder);
  return { folder, ...declaration };
}

/** Refuses a preparation of another folder, and one whose declaration is no longer the checkout's. */
function holdsPreparation(folder: string, prepared: PreparedOpener): PreparedOpener {
  if (prepared.folder !== folder) throw new Error(`the preparation handed on is of ${prepared.folder}, not of ${folder}`);
  const { prepare, module } = readOpenerDeclaration(folder);
  if (canonical([prepare, module]) !== canonical([prepared.prepare, prepared.module])) {
    throw new Error(`conformance/opener.json of ${folder} is not the one it was prepared by`);
  }
  return prepared;
}

/** Loads the declared module and calls its default export with the given input, or with nothing. */
async function loadOpenerModule<TAccount>(folder: string, declaration: OpenerDeclaration, input: Record<string, unknown> | undefined): Promise<Opened<TAccount>> {
  const modulePath = path.resolve(path.join(folder, 'conformance', declaration.module));
  let imported: unknown;
  try { imported = await import(pathToFileURL(modulePath).href); }
  catch (error) { throw new Error(`the selected opener module ${declaration.module} could not be loaded: ${oneLine(error)}`); }
  const opener = imported as { default?: unknown };
  if (typeof opener.default !== 'function') throw new Error(`the selected opener module ${declaration.module} has no default export function.`);
  const opened = await (input === undefined
    ? (opener.default as () => Promise<unknown>)()
    : (opener.default as (given: Record<string, unknown>) => Promise<unknown>)(input));
  if (opened === null || typeof opened !== 'object' || typeof (opened as { open?: unknown }).open !== 'function') {
    throw new Error(`the selected opener module ${declaration.module} did not answer { open, end? }.`);
  }
  if ((opened as { end?: unknown }).end !== undefined && typeof (opened as { end?: unknown }).end !== 'function') {
    throw new Error(`the selected opener module ${declaration.module}: end is not a function.`);
  }
  return opened as Opened<TAccount>;
}

/**
 * Opens a selected checkout once, calling the opener's default export with `input` where it is given and with nothing
 * where it is not. Domain harnesses adapt `opened.open` to their contract-specific account. With `prepared`, what
 * `prepareOpener` answered for this folder, no prepare argv is run.
 */
export async function loadOpener<TAccount = unknown>(folder: string, input?: Record<string, unknown>, prepared?: PreparedOpener): Promise<Opened<TAccount>> {
  const given = openerInputOf(input);
  const declaration = prepared === undefined ? await prepareOpener(folder) : holdsPreparation(folder, prepared);
  return loadOpenerModule<TAccount>(folder, declaration, given);
}

/**
 * Caches one opened checkout per run for each folder together with its input, keeps each folder's preparation run
 * once however many inputs open it concurrently, and ends each opened checkout at run end.
 */
export class OpenedRuns<TAccount = unknown> {
  private readonly pending = new Map<string, Promise<Opened<TAccount>>>();
  private readonly prepared = new Map<string, Promise<PreparedOpener>>();

  /** Prepares a folder for this run without opening it, once with every `open` of it, and answers what `take` takes. */
  prepare(folder: string): Promise<PreparedOpener> {
    let preparation = this.prepared.get(folder);
    if (!preparation) {
      preparation = prepareOpener(folder);
      this.prepared.set(folder, preparation);
      const started = preparation;
      started.catch(() => { if (this.prepared.get(folder) === started) this.prepared.delete(folder); });
    }
    return preparation;
  }

  /** Takes a preparation made elsewhere, in another process say: until the run ends, `open` runs no prepare for its folder. */
  take(prepared: PreparedOpener): void {
    this.prepared.set(prepared.folder, Promise.resolve(holdsPreparation(prepared.folder, prepared)));
  }

  async open(folder: string, input?: Record<string, unknown>): Promise<Opened<TAccount>> {
    const given = openerInputOf(input);
    const key = given === undefined ? folder : `${folder}\u0000${canonical(given)}`;
    let opening = this.pending.get(key);
    if (!opening) {
      opening = (async () => {
        const declaration = await this.prepare(folder);
        return loadOpenerModule<TAccount>(folder, declaration, given);
      })();
      this.pending.set(key, opening);
      const started = opening;
      started.catch(() => { if (this.pending.get(key) === started) this.pending.delete(key); });
    }
    return opening;
  }
  /** Caches one verified bundle entrypoint together with its input for this run and closes it in endRun. */
  async openBundle(source: BundleSource, verify: BundleVerifier, request: BundleOpenRequest, input?: Record<string, unknown>): Promise<Opened<TAccount>> {
    const given = openerInputOf(input);
    const key = `bundle:${path.resolve(source.root)}:${request.entrypoint}:${JSON.stringify(request.expected ?? {})}${given === undefined ? '' : `\u0000${canonical(given)}`}`;
    let opening = this.pending.get(key);
    if (!opening) {
      opening = openVerifiedBundle<TAccount>(source, verify, request, given);
      this.pending.set(key, opening);
      const started = opening;
      started.catch(() => { if (this.pending.get(key) === started) this.pending.delete(key); });
    }
    return opening;
  }

  async endRun(): Promise<void> {
    const pending = [...this.pending.values()];
    this.pending.clear();
    this.prepared.clear();
    let failure: unknown;
    for (const opening of pending) {
      try { const opened = await opening; await opened.end?.(); }
      catch (error) { if (failure === undefined) failure = error; }
    }
    if (failure !== undefined) throw failure;
  }
}
