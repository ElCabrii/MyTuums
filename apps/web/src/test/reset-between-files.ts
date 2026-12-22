import { vi } from "vitest";

/** What a test patches: the globals, the document, and the jsdom or Node classes behind them. */
type PatchTarget = typeof globalThis | Document | Navigator | typeof URL | Element;

/**
 * Both Vitest projects run with `isolate: false`: a worker keeps its process,
 * its globals and its `node_modules` for many test files. This gives each file
 * a clean start again. Both setup files call it before anything else, so
 * everything they and the test file import afterwards is evaluated afresh.
 *
 * Restored: the module cache (app modules, stores, seams, mocks), stubbed
 * globals and env, fake timers, and every property a file added to or replaced
 * on the given objects. Not restored: `window` and `document` listeners, pending
 * real timers, other objects a test patches, and the state of an externalized
 * dependency (one that keeps state belongs in `server.deps.inline` in
 * `vitest.config.ts`).
 */
export function resetBetweenFiles(targets: readonly PatchTarget[]): void {
  vi.resetModules();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();

  // The first file in a worker records the pristine state; later files restore it.
  if (globalThis.__pristine) globalThis.__pristine.forEach(restore);
  else globalThis.__pristine = targets.map(snapshot);
}

export interface Snapshot {
  target: PatchTarget;
  properties: Map<string, { descriptor: PropertyDescriptor; value: ReturnType<typeof read> }>;
}

declare global {
  var __pristine: Snapshot[] | undefined;
}

/** `__name` globals belong to Vitest and to libraries' own bookkeeping. */
const names = (target: PatchTarget) =>
  Object.getOwnPropertyNames(target).filter((name) => !name.startsWith("__"));

/**
 * The value is read as well as the descriptor: Vitest exposes the jsdom globals
 * as accessors, so assigning one changes what it returns, not its descriptor.
 */
function read(target: PatchTarget, name: string) {
  try {
    // SAFETY: `name` is one of the target's own property names.
    return target[name as keyof PatchTarget];
  } catch {
    // A prototype accessor read on the prototype itself; it has no value.
    return undefined;
  }
}

export function snapshot(target: PatchTarget): Snapshot {
  return {
    target,
    properties: new Map(
      names(target).map((name) => [
        name,
        {
          descriptor: Object.getOwnPropertyDescriptor(target, name)!,
          value: read(target, name),
        },
      ]),
    ),
  };
}

export function restore({ target, properties }: Snapshot): void {
  for (const name of names(target)) {
    if (!properties.has(name)) Reflect.deleteProperty(target, name);
  }
  for (const [name, { descriptor, value }] of properties) {
    const current = Object.getOwnPropertyDescriptor(target, name);
    if (
      !current ||
      current.value !== descriptor.value ||
      current.get !== descriptor.get ||
      current.set !== descriptor.set
    ) {
      Reflect.defineProperty(target, name, descriptor);
    }
    if (read(target, name) !== value) Reflect.set(target, name, value);
  }
}
