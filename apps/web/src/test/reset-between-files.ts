import { vi } from "vitest";

/**
 * Both Vitest projects run with `isolate: false`: a worker keeps its process,
 * its globals and its `node_modules` for many test files. This gives each file
 * a clean start again. Both setup files call it before anything else, so
 * everything they and the test file import afterwards is evaluated afresh.
 *
 * Restored: the module cache (app modules, stores, seams, mocks), stubbed
 * globals, fake timers, and every property a file added to or replaced on the
 * given objects. Not restored: the state of an externalized dependency, so one
 * that keeps state belongs in `server.deps.inline` in `vitest.config.ts`.
 */
/** What a test patches: the globals, the document, and the jsdom or Node classes behind them. */
type PatchTarget = typeof globalThis | Document | Navigator | typeof URL | Element;

export function resetBetweenFiles(targets: readonly PatchTarget[]): void {
  vi.resetModules();
  vi.useRealTimers();
  vi.unstubAllGlobals();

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

/** The jsdom internals behind `requestAnimationFrame`. */
interface RenderingScheduler {
  constructor: new (root: Document) => RenderingScheduler;
}

interface JsdomInternals {
  _document: Document;
  _renderingScheduler: RenderingScheduler;
}

/**
 * jsdom times its animation frames with whatever `setTimeout` is global when a
 * frame is first needed. Under a test's fake timers that timer never fires, and
 * the window renders no frame again: menus, selects and focus moves in every
 * later file of the worker then fail, depending on timing.
 */
export async function restartAnimationFrames(): Promise<void> {
  const jsdomWindow: Window = window;
  // SAFETY: `reset-between-files.dom.test.ts` fails if a jsdom upgrade renames
  // or changes these internals.
  const view = jsdomWindow as Window & JsdomInternals;
  view._renderingScheduler = new view._renderingScheduler.constructor(view._document);
  // Runs what the last file left queued, so a library waiting on it moves on.
  await new Promise((resolve) => view.requestAnimationFrame(resolve));
}
