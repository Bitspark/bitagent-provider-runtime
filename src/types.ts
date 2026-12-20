/** Domain-neutral input passed from a composition to a selected provider. */
export type RuntimeInput = Record<string, unknown>;

/** Common telemetry fields. Providers may add fields owned by their implementation. */
export type RuntimeMeter = {
  adapterMs?: number;
  callsBelow?: number;
  kernelMs?: number;
  storeMs?: number;
  wholeMs?: number;
  [field: string]: unknown;
};

export type RuntimeOutcome<TAnswer = unknown, TMeter = RuntimeMeter> = {
  answer: TAnswer;
  meter?: TMeter;
};

/** Capability declarations are data supplied by a provider instance. */
export type RuntimeOffers = {
  horizonWrites?: number;
  hold?: string[];
  callers?: string[];
  system?: true;
  restore?: true;
  [field: string]: unknown;
};

/** A held operation exposes completion and an explicit release action. */
export interface RuntimeHold {
  reached: Promise<void>;
  release(): void;
}

/** The runtime lifecycle and telemetry seam. Answer meaning belongs to the domain contract. */
export interface RuntimeInstance<TAnswer = unknown, TMeter = RuntimeMeter> {
  call(op: string, input: RuntimeInput, as?: string): Promise<RuntimeOutcome<TAnswer, TMeter>>;
  system?(act: string, input?: unknown, how?: unknown): Promise<RuntimeOutcome<TAnswer, TMeter>>;
  restore?(): Promise<void>;
  close(): Promise<unknown>;
  offers?: RuntimeOffers;
  hold?(op: string): Promise<RuntimeHold>;
}

/** A provider adapts a selected implementation into the domain harness instance. */
export type RuntimeProvider<TInstance extends RuntimeInstance = RuntimeInstance> =
  (input: RuntimeInput) => Promise<TInstance>;

/** A composition entry that can be invoked after its selected checkout is prepared. */
export type RuntimeEntry<TInstance extends RuntimeInstance = RuntimeInstance> = RuntimeProvider<TInstance>;
