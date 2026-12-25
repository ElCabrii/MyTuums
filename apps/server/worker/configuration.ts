import { z } from "zod";
import { clientVersionPattern } from "@my-tuums/api/rest/client-version";

/** One definition of the application Worker's environment checks. */
export const configuration = z
  .object({
    WEB_ORIGIN: z.enum(["https://preview.mytuums.com", "https://mytuums.com"]),
    ACCESS_TEAM_DOMAIN: z.literal("https://mytuums.cloudflareaccess.com"),
    ACCESS_AUDIENCE: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    ACCESS_MODE: z.enum(["required", "public"]).default("required"),
    CLOUDFLARE_ACCOUNT_ID: z.literal("734f3b84571b1967e6940140a0b7d75f"),
    STREAM_NAMESPACE: z.enum(["mytuums-preview", "mytuums-production"]),
    EMAIL_FROM: z.literal("noreply@mytuums.com"),
    GOOGLE_ANALYTICS: z.enum(["enabled", "disabled"]).default("disabled"),
    // Absent or "off" is normal operation; "writes-blocked" is set for the
    // database copy. Deployed per release with `wrangler deploy --var`.
    MAINTENANCE_MODE: z.enum(["off", "writes-blocked"]).default("off"),
    /** What `/health` names, so a deploy can wait for it. Set by the deploy command only. */
    RELEASE: z.string().optional(),
    MIN_CLIENT_IOS: z.string().regex(clientVersionPattern).or(z.literal("")).optional(),
    MIN_CLIENT_ANDROID: z.string().regex(clientVersionPattern).or(z.literal("")).optional(),
    MIN_CLIENT_DESKTOP: z.string().regex(clientVersionPattern).or(z.literal("")).optional(),
    BETTER_AUTH_SECRET: z.string().min(32),
    APPEAL_TOKEN_SECRET: z.string().min(32),
    WEB_PUSH_PUBLIC_KEY: z
      .string()
      .regex(/^B[A-Za-z0-9_-]{86}$/)
      .optional(),
    STREAM_API_TOKEN: z.string().min(1),
    GOOGLE_CLIENT_ID: z.string().min(1),
    GOOGLE_CLIENT_SECRET: z.string().min(1),
    DISCORD_CLIENT_ID: z.string().min(1),
    DISCORD_CLIENT_SECRET: z.string().min(1),
    TWITCH_CLIENT_ID: z.string().min(1),
    TWITCH_CLIENT_SECRET: z.string().min(1),
  })
  .refine((config) => {
    if (config.WEB_ORIGIN === "https://mytuums.com")
      return config.STREAM_NAMESPACE === "mytuums-production" && config.ACCESS_MODE === "public";
    if (config.ACCESS_MODE !== "required" || !config.ACCESS_AUDIENCE) return false;
    return (
      config.WEB_ORIGIN === "https://preview.mytuums.com" &&
      config.STREAM_NAMESPACE === "mytuums-preview"
    );
  }, "Origin and Stream namespace must belong to the same environment.");
