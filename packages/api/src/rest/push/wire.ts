import type { pushStatus } from "../../push.js";

export function wirePushStatus(status: Awaited<ReturnType<typeof pushStatus>>) {
  return { publicKey: status.publicKey, endpoint: status.endpoint };
}
