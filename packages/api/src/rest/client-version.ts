import { AppError, restErrorBody } from "../errors.js";

export const clientVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export type ClientPlatform = "ios" | "android" | "desktop";
export type ClientMinimums = Partial<Record<ClientPlatform, string>>;

/** Components are compared as decimal strings, so even very large versions remain exact. */
export function clientVersionError(header: string | null, minimums: ClientMinimums) {
  if (header === null) return null;
  const match = /^(ios|android|desktop)\/(.+)$/.exec(header);
  if (!match || !clientVersionPattern.test(match[2] ?? "")) {
    throw new AppError("BAD_REQUEST", { message: "Invalid client version header." });
  }
  // SAFETY: the matched platform is restricted to these three literals.
  const platform = match[1] as ClientPlatform;
  const version = match[2] ?? "";
  const minimum = minimums[platform];
  if (!minimum) return null;
  const actual = version.split(".");
  const required = minimum.split(".");
  for (let i = 0; i < 3; i++) {
    const a = actual[i] ?? "";
    const b = required[i] ?? "";
    if (a.length !== b.length) return a.length < b.length ? { platform, minimum } : null;
    if (a !== b) return a < b ? { platform, minimum } : null;
  }
  return null;
}

export function clientVersionResponse(header: string | null, minimums: ClientMinimums) {
  try {
    const details = clientVersionError(header, minimums);
    return details
      ? Response.json(
          { error: { code: "CLIENT_TOO_OLD", message: "Please update your app.", details } },
          { status: 426 },
        )
      : null;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return Response.json(restErrorBody(error), { status: error.status });
  }
}
