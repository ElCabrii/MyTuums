import * as z from "zod";

/** 96 random bits as base64url: link IDs and Gaming's opaque account IDs. */
export const opaqueIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16}$/);
/** RPC carries plain data only, so times are ISO strings in UTC. */
export const isoDateTimeSchema = z.iso.datetime();
/** The one-use code Riot puts on the return address. */
export const authorizationCodeSchema = z.string().min(1).max(4096);
export const cursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);

/** The first argument of every method. Gaming refuses to commit after `deadline`. */
export const callSchema = z.object({ requestId: z.uuid(), deadline: isoDateTimeSchema });
export type Call = z.infer<typeof callSchema>;

export const environmentSchema = z.enum(["development", "test", "preview", "production"]);
export type Environment = z.infer<typeof environmentSchema>;

/** `ctx.props` of the MyTuums bindings. Only `core-jobs` may call `reconcileLinks`. */
export const gamingInternalPropsSchema = z.object({
  caller: z.enum(["core-app", "core-jobs"]),
  environment: environmentSchema,
});
export type GamingInternalProps = z.infer<typeof gamingInternalPropsSchema>;

/** `ctx.props` of the stats-web binding. */
export const statsPublicPropsSchema = z.object({
  caller: z.literal("stats-web"),
  environment: environmentSchema,
});
export type StatsPublicProps = z.infer<typeof statsPublicPropsSchema>;

/** Failures every method may return. */
export const COMMON_ERRORS = ["INVALID_ARGUMENT", "UNAVAILABLE", "MAINTENANCE"] as const;
export type CommonError = (typeof COMMON_ERRORS)[number];

/** Expected failures are returned; a throw always means an infrastructure failure. */
export type RpcResult<T, E extends string = never> =
  | { ok: true; data: T }
  | { ok: false; error: { code: E | CommonError; retryAfterSeconds?: number } };

/** The schema of `RpcResult<T, E>`. */
export function rpcResultSchema<Data extends z.ZodType, const E extends string = never>(
  data: Data,
  errors: readonly E[] = [],
) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), data }),
    z.object({
      ok: z.literal(false),
      error: z.object({
        code: z.enum([...COMMON_ERRORS, ...errors]),
        retryAfterSeconds: z.int().nonnegative().optional(),
      }),
    }),
  ]);
}

/** One method: Gaming parses `input`, the caller parses `result`. */
export function rpcMethod<
  Input extends z.ZodType,
  Data extends z.ZodType,
  const E extends string = never,
>(input: Input, data: Data, errors?: readonly E[]) {
  return { input, result: rpcResultSchema(data, errors) };
}

/** The TypeScript signature of an `rpcMethod`. */
export type RpcSignature<Method extends { input: z.ZodType; result: z.ZodType }> = (
  call: Call,
  input: z.infer<Method["input"]>,
) => Promise<z.infer<Method["result"]>>;

export const pageSchema = <Item extends z.ZodType>(item: Item) =>
  z.object({ items: z.array(item), nextCursor: cursorSchema.nullable() });
