export function present<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new TypeError(`Expected ${what} to be present`);
  return value;
}

export function instanceOf<T>(ctor: abstract new (...args: never[]) => T, value: unknown): T {
  if (!(value instanceof ctor)) throw new TypeError(`Expected an instance of ${ctor.name}`);
  return value;
}
