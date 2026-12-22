import type { OutgoingEmail } from "@my-tuums/auth";
import { createAuth } from "@my-tuums/auth";
import { createAuthRateLimitStorage } from "@my-tuums/auth/rate-limit-storage";
import { createRequestScope } from "@my-tuums/db/request-database";
import {
  moderationRemovalEmail,
  passwordResetEmail,
  verificationEmail,
  otpEmail,
} from "../../../../packages/auth/src/email.js";
import { AuthRateLimitCounter } from "../auth-rate-limit-counter.js";

export { AuthRateLimitCounter };

// Real auth and templates, isolated Postgres and a captured delivery transport.
// This fixture is never deployed or connected to an email provider.
const emails: OutgoingEmail[] = [];

interface Env {
  DATABASE_URL: string;
  AUTH_COUNTERS: DurableObjectNamespace<AuthRateLimitCounter>;
}

let scope: ReturnType<typeof createRequestScope> | undefined;
let auth: ReturnType<typeof createAuth> | undefined;
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = "https://auth-private.example.test";
    const path = new URL(request.url).pathname;
    if (path === "/captured-emails") return Response.json(emails);
    if (path === "/auth-templates") {
      const link = `${origin}/verify?token=synthetic`;
      return Response.json(
        await Promise.all([
          passwordResetEmail(origin, link, "en"),
          verificationEmail(origin, link, "en"),
          otpEmail(origin, "000000", "en"),
        ]),
      );
    }
    if (path === "/moderation-template") {
      return Response.json(
        await moderationRemovalEmail(
          origin,
          {
            postText: "<script>synthetic</script>",
            attachmentCount: 0,
            reason: "synthetic reason",
            appealUrl: `${origin}/appeal?token=synthetic`,
            appealDays: 7,
          },
          "fr",
        ),
      );
    }
    // One connection per request, exactly as the application Worker runs it.
    scope ??= createRequestScope(env.DATABASE_URL, { applicationName: "mytuums-app" });
    auth ??= createAuth({
      db: scope.db,
      origin,
      secret: "native-auth-email-test-secret-at-least-32-chars",
      sendEmail: (email) => {
        if (email.to === "native-provider-failure@example.com") {
          throw new Error(`synthetic-provider-credential ${email.to} ${email.text}`);
        }
        emails.push(email);
        return Promise.resolve();
      },
      rateLimitStorage: createAuthRateLimitStorage(env.AUTH_COUNTERS),
    });
    return scope.run(() => auth!.handler(request));
  },
};
