# bitagent-provider-runtime

This package defines the domain-neutral boundary used to open, run, observe, and close a selected provider.

The runtime has no dependency on a store, kernel, runner, station, or contract. A domain harness supplies the adapter that
turns the opener's account into that domain's instance. The runtime owns preparation, module loading, provider entry
shape, lifecycle, optional side capabilities, and the common call outcome and meter envelopes.

## SPI

```ts
export type RuntimeInput = Record<string, unknown>;

export type RuntimeOutcome<TAnswer = unknown, TMeter = RuntimeMeter> = {
  answer: TAnswer;
  meter?: TMeter;
};

export interface RuntimeInstance<TAnswer = unknown, TMeter = RuntimeMeter> {
  call(op: string, input: RuntimeInput, as?: string): Promise<RuntimeOutcome<TAnswer, TMeter>>;
  system?(act: string, input?: unknown, how?: unknown): Promise<RuntimeOutcome<TAnswer, TMeter>>;
  restore?(): Promise<void>;
  close(): Promise<unknown>;
  offers?: RuntimeOffers;
  hold?(op: string): Promise<RuntimeHold>;
}

export type RuntimeProvider<TInstance extends RuntimeInstance = RuntimeInstance> =
  (input: RuntimeInput) => Promise<TInstance>;
```

`RuntimeInstance` intentionally treats the answer as an opaque type. The contract harness owns the answer definition and
its operation semantics. `RuntimeMeter` is a common telemetry envelope and permits domain-specific fields through its
index signature.

The opener declaration is `conformance/opener.json`.

```json
{ "prepare": [["npm", "run", "prepare"]], "module": "opener.mjs" }
```

The module exports a default function that returns an opened value with an optional `end` function. The caller supplies
`adaptOpened` to translate that value into its contract-specific instance. This keeps preparation and lifecycle in the
runtime while leaving contract meaning in the consuming harness.

## Ownership

- Providers supply `RuntimeProvider` entries and contract-specific answers.
- Contract harnesses invoke `RuntimeInstance` and own case assertions.
- Compositions select a provider and retain the lock and result evidence.
- This package owns no implementation names or contract operation catalogue.
