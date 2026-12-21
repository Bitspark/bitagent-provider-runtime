/** Domain-neutral input passed from a composition to a selected provider. */
export type RuntimeInput = Record<string, unknown>;

/** Common telemetry envelope. Names inside the maps are declared by the provider. */
export type RuntimeMeter = {
  durationsMs?: Readonly<Record<string, number>>;
  counts?: Readonly<Record<string, number>>;
  [field: string]: unknown;
};

export type RuntimeOutcome<TAnswer = unknown, TMeter = RuntimeMeter> = {
  answer: TAnswer;
  meter?: TMeter;
};

/** Capability declarations are data supplied by a provider instance. */
export type RuntimeOffers = {
  capabilities?: readonly string[];
  [field: string]: unknown;
};

/** A held operation exposes completion and an explicit release action. */
export interface RuntimeHold {
  reached: Promise<void>;
  release(): void;
}

/** The runtime lifecycle and telemetry seam. Domain calls belong to the family harness. */
export interface RuntimeInstance<TAnswer = unknown, TMeter = RuntimeMeter> {
  open(...args: readonly unknown[]): Promise<unknown>;
  hold?(label: string): Promise<RuntimeHold>;
  restore?(): Promise<void>;
  observe?(input?: unknown): Promise<RuntimeOutcome<TAnswer, TMeter>>;
  close(): Promise<unknown>;
  offers?: RuntimeOffers;
}

/** A provider adapts a selected implementation into the domain harness instance. */
export type RuntimeProvider<TInstance extends RuntimeInstance = RuntimeInstance> =
  (input: RuntimeInput) => Promise<TInstance>;

/** A composition entry that can be invoked after its selected checkout is prepared. */
export type RuntimeEntry<TInstance extends RuntimeInstance = RuntimeInstance> = RuntimeProvider<TInstance>;
