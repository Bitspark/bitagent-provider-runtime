# bitagent-provider-runtime

This package defines the domain-neutral boundary used to select, prepare, open, observe, and close a provider.

The runtime has no dependency on a store, kernel, runner, station, or domain
contract. What a verifier has to say about a bundle is its own type,
`VerifiedBundle`, so any tool can make the bundles. A domain harness supplies the adapter that
turns the opener's opened value into that domain's instance. The runtime owns
preparation, module loading, provider entry shape, lifecycle, optional side
capabilities, and the common observation outcome and meter envelopes. A family
harness owns its call names, inputs, caller identities, answer mapping, and
case assertions.

## SPI

```ts
export type RuntimeInput = Record<string, unknown>;

export type RuntimeOutcome<TAnswer = unknown, TMeter = RuntimeMeter> = {
  answer: TAnswer;
  meter?: TMeter;
};

export type RuntimeMeter = {
  durationsMs?: Readonly<Record<string, number>>;
  counts?: Readonly<Record<string, number>>;
  [field: string]: unknown;
};

export type RuntimeOffers = {
  capabilities?: readonly string[];
  [field: string]: unknown;
};

export interface RuntimeInstance<TAnswer = unknown, TMeter = RuntimeMeter> {
  open(...args: readonly unknown[]): Promise<unknown>;
  hold?(label: string): Promise<{ reached: Promise<void>; release(): void }>;
  restore?(): Promise<void>;
  observe?(input?: unknown): Promise<RuntimeOutcome<TAnswer, TMeter>>;
  close(): Promise<unknown>;
  offers?: RuntimeOffers;
}

export type RuntimeProvider<TInstance extends RuntimeInstance = RuntimeInstance> =
  (input: RuntimeInput) => Promise<TInstance>;
```

`RuntimeInstance` intentionally has no domain operation catalogue. The family harness owns the answer definition and
its operation semantics, and adapts the opened value to that contract. Meter keys and offered capability names are
declared by the selected provider instead of being store- or kernel-specific fields.

The opener declaration is `conformance/opener.json`.

```json
{ "prepare": [["npm", "run", "prepare"]], "module": "opener.mjs" }
```

The module exports a default function that returns an opened value with an `open` function and an optional `end` function.
`loadOpener(folder, input?)` calls that default export with `input` where it is given, and with nothing where it is not;
an input that is no JSON object is refused with one line before anything is prepared or opened. The caller supplies the
adapter that translates that value into its contract-specific instance. This keeps preparation and lifecycle in the
runtime while leaving contract meaning in the consuming harness.

The first phase runs each declared `prepare` argv in the selected checkout before importing the opener. This is a
transition step for repositories that still build at open time. With a finished bundle, nothing is prepared, and the
opener loads only what the verifier has found whole. The declaration remains the lifecycle seam and does
not own the build policy. `OpenedRuns.open(folder, input?)` keeps one opened checkout for each folder together with its
input (the same JSON object in another order of its members is the same), runs `prepare` once for a folder in a run
however many inputs it is opened with, also where two are opened at once, and ends each opened checkout at run end.

Where several processes open one checkout, one of them prepares it and hands the answer to the others, for a `prepare`
that installs in the checkout would take away what another process is using. `prepareOpener(folder)`, or
`OpenedRuns.prepare(folder)`, runs the argvs and answers a `PreparedOpener`, plain JSON. `loadOpener(folder, input,
prepared)` and `OpenedRuns.take(prepared)` use it and run none. It is refused where it is of another folder, or where
the checkout's `opener.json` declares something else by then. Nobody else notices a checkout that changes after it was
prepared: that is for the one who hands it on. `endRun` forgets it with the run.

The verified-bundle seam is supplied by the caller's verifier and consumed by this runtime.

```ts
export type Opened<TAccount = unknown> = {
  open: (...args: any[]) => Promise<TAccount>;
  end?: () => Promise<void> | void;
};

export type BundleSource = { root: string };

export type BundleIdentity = {
  bundleId: string;
  bundleDigest: `sha256:${string}`;
  lockDigest: `sha256:${string}`;
  manifestDigest: `sha256:${string}`;
};

export type BundleEntrypoint = {
  name: string;
  path: string;
  component: string;
};

export type VerifiedBundle = BundleIdentity & {
  entrypoints: readonly BundleEntrypoint[];
};

export type BundleOpenRequest = {
  entrypoint: string;
  expected?: Partial<BundleIdentity>;
};

export type BundleVerifier = (
  source: BundleSource,
  request: BundleOpenRequest,
) => Promise<VerifiedBundle> | VerifiedBundle;

export function openVerifiedBundle<TAccount = unknown>(
  source: BundleSource,
  verify: BundleVerifier,
  request: BundleOpenRequest,
  input?: Record<string, unknown>,
): Promise<Opened<TAccount>>;
```

`openVerifiedBundle(source, verify, request, input?)` and `OpenedRuns.openBundle(source, verify, request, input?)` hand
on `input` as `loadOpener` and `OpenedRuns.open` do: the default export is called with it where it is given and with
nothing where it is not, one bundle is kept open for each input, and an input that is no JSON object is refused before
the bundle is verified. The input is no part of the bundle, so the verifier is not told it and the bundle's identity
does not say it. A runner that records a run records the input beside the bundle's digest.

The caller brings the `BundleVerifier`. It holds the files of the unpacked bundle against its manifest, then returns
the identity and entrypoints. Provider-runtime invokes that verifier before importing the selected entrypoint, checks
the identity and path boundary, and owns the opened value's `open` and optional `end` lifecycle. Each materialized root is reserved to its first verified bundle
digest for the lifetime of the process. Reusing that root for another digest
is refused, so a provider must materialize a later bundle in a fresh root. A
family harness invokes `openVerifiedBundle` and adapts the returned value to
its own contract. No store, kernel or family operation names cross this SPI.
`checkoutFolder(input, field, identity?)` requires the caller to name the input field. When the composition has a pinned
source commit, it can pass `{ commit }` as the identity and the runtime refuses a checkout at another commit before
the opener runs. The digests of a lock and a bundle come from the caller, and the runtime only compares them.

## Ownership

- Providers supply `RuntimeProvider` entries and contract-specific answers.
- Contract harnesses adapt the opened value, invoke their own contract operations, and own case assertions.
- Compositions select a provider and retain the lock and result evidence.
- This package owns no implementation names or contract operation catalogue.
