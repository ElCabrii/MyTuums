import { useEffect, useState } from "react";
import { isReturningVisitor } from "@/lib/returning-visitor";

/**
 * Code only signed-in people use, kept out of the pages others read too. A
 * device that has had a session fetches it at once, beside /get-session.
 */
export function signedInChunk<Module>(importModule: () => Promise<Module>) {
  let loaded: Module | undefined;
  const load = async () => {
    loaded = await importModule();
    return loaded;
  };
  if (isReturningVisitor()) void load().catch(() => undefined);
  return { load, current: () => loaded };
}

/**
 * The chunk, `undefined` until it is here. Not `lazy`: React keeps a Suspense
 * placeholder up for at least 300 ms, and this one is often here already. A
 * failed download is thrown, for the error boundary around the caller.
 */
export function useSignedInChunk<Module>({
  load,
  current,
}: ReturnType<typeof signedInChunk<Module>>) {
  const [loaded, setLoaded] = useState(current);
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    if (!loaded) void load().then(setLoaded, setError);
  }, [loaded, load]);
  if (error) throw error;
  return loaded;
}
