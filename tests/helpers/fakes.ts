type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function fakeFetch(impl: FetchImpl): typeof fetch {
  return Object.assign(impl, { preconnect: () => {} });
}

type DeepPartial<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

export type ChromeFake = DeepPartial<typeof chrome>;

export function currentChrome(): unknown {
  const value: unknown = Reflect.get(globalThis, "chrome");
  return value;
}

export function installChrome(fake: ChromeFake): void {
  Reflect.set(globalThis, "chrome", fake);
}

export function installGlobal(name: string, value: unknown): void {
  Reflect.set(globalThis, name, value);
}
