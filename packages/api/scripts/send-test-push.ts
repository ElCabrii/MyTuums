/**
 * Sends one test push to a device through the production FCM or APNs sender,
 * for the by-hand provider check (see docs/native-clients/contract.md, Push).
 * Credentials are read from files you keep outside the repository and are
 * never printed. Runs in Node because local workerd speaks only HTTP/1.1 and
 * APNs requires HTTP/2; undici is given `allowH2` for that.
 *
 *   pnpm --filter @my-tuums/api send:test-push fcm <service-account.json> <device-token>
 *   pnpm --filter @my-tuums/api send:test-push apns <apns.json> <device-token> [sandbox|production]
 *
 * `apns.json` holds `{ "teamId", "keyId", "topic", "privateKeyPath" }`.
 */
import { readFileSync } from "node:fs";
import { Agent, setGlobalDispatcher } from "undici";
import { z } from "zod";
import { createApnsSender, createFcmSender } from "../src/device-push-senders.js";

const [channel, credentialsPath, token, environment = "sandbox"] = process.argv.slice(2);
if (!channel || !credentialsPath || !token) {
  console.error(
    "Usage: send-test-push <fcm|apns> <credentials file> <device token> [sandbox|production]",
  );
  process.exit(2);
}

// Node's built-in fetch honours undici's global dispatcher.
const dispatcher = new Agent({ allowH2: true });
setGlobalDispatcher(dispatcher);

const apnsFile = z.object({
  teamId: z.string(),
  keyId: z.string(),
  topic: z.string(),
  privateKeyPath: z.string(),
});

const sender =
  channel === "fcm"
    ? createFcmSender(readFileSync(credentialsPath, "utf8"))
    : (() => {
        const file = apnsFile.parse(JSON.parse(readFileSync(credentialsPath, "utf8")));
        return createApnsSender({ ...file, privateKey: readFileSync(file.privateKeyPath, "utf8") });
      })();

const result = await sender.send(
  {
    token,
    environment:
      channel === "apns" ? (environment === "production" ? "production" : "sandbox") : null,
  },
  { kind: "notification", notificationId: "test-push" },
);
console.log(`Provider answered: ${result}`);
await dispatcher.close();
process.exit(result === "sent" ? 0 : 1);
