/** The opener's input, where given: one JSON object, or undefined. Anything else is refused with one line. */
export function openerInputOf(input: unknown): Record<string, unknown> | undefined {
  if (input === undefined) return undefined;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`the opener input is not a JSON object: ${JSON.stringify(input) ?? String(input)}`);
  }
  return input as Record<string, unknown>;
}

/** The same JSON object with its members in another order has the same canonical text. */
export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
};
