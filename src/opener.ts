import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export type OpenerDeclaration = { prepare: string[][]; module: string };
export type Opened<TAccount = unknown> = { open: (...args: any[]) => Promise<TAccount>; end?: () => Promise<void> | void };

type RawDeclaration = { prepare?: unknown; module?: unknown };
const oneLine = (error: unknown): string => {
  const text = error instanceof Error ? (error.message || error.name || String(error)) : String(error);
  return text.split(/\r?\n/, 1)[0];
};

/** Resolves the selected checkout from the conventional `store` runtime input field. */
export function checkoutFolder(input: Record<string, unknown>, field = 'store'): string {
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

export function runPrepare(argv: string[], folder: string, env: NodeJS.ProcessEnv = process.env): void {
  const command = process.platform === 'win32' && argv[0] === 'npm' ? 'npm.cmd' : argv[0]!;
  const result = spawnSync(command, argv.slice(1), {
    cwd: folder,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(command === 'npm.cmd' && { shell: true }),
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

/** Opens a selected checkout once. Domain harnesses adapt `opened.open` to their contract-specific account. */
export async function loadOpener<TAccount = unknown>(folder: string): Promise<Opened<TAccount>> {
  const declaration = readOpenerDeclaration(folder);
  for (const argv of declaration.prepare) runPrepare(argv, folder);
  const modulePath = path.resolve(path.join(folder, 'conformance', declaration.module));
  let imported: unknown;
  try { imported = await import(pathToFileURL(modulePath).href); }
  catch (error) { throw new Error(`the selected opener module ${declaration.module} could not be loaded: ${oneLine(error)}`); }
  const opener = imported as { default?: unknown };
  if (typeof opener.default !== 'function') throw new Error(`the selected opener module ${declaration.module} has no default export function.`);
  const opened = await (opener.default as () => Promise<unknown>)();
  if (opened === null || typeof opened !== 'object' || typeof (opened as { open?: unknown }).open !== 'function') {
    throw new Error(`the selected opener module ${declaration.module} did not answer { open, end? }.`);
  }
  if ((opened as { end?: unknown }).end !== undefined && typeof (opened as { end?: unknown }).end !== 'function') {
    throw new Error(`the selected opener module ${declaration.module}: end is not a function.`);
  }
  return opened as Opened<TAccount>;
}

/** Caches one opened checkout per run and ends each opened checkout at run end. */
export class OpenedRuns<TAccount = unknown> {
  private readonly pending = new Map<string, Promise<Opened<TAccount>>>();
  async open(folder: string): Promise<Opened<TAccount>> {
    let opening = this.pending.get(folder);
    if (!opening) {
      opening = loadOpener<TAccount>(folder);
      this.pending.set(folder, opening);
      const started = opening;
      started.catch(() => { if (this.pending.get(folder) === started) this.pending.delete(folder); });
    }
    return opening;
  }
  async endRun(): Promise<void> {
    const pending = [...this.pending.values()];
    this.pending.clear();
    let failure: unknown;
    for (const opening of pending) {
      try { const opened = await opening; await opened.end?.(); }
      catch (error) { if (failure === undefined) failure = error; }
    }
    if (failure !== undefined) throw failure;
  }
}
