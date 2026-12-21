import { getIP } from "better-auth/api";

/** Written only by the HTTP boundary after verifying the deployment's proxy. */
export const CLIENT_IP_HEADER = "x-mytuums-client-ip";

export const clientIpOptions = { ipAddressHeaders: [CLIENT_IP_HEADER] };

/** Share Better Auth's IPv4/IPv6 normalization and IPv6 /64 budgets with the API. */
export function getClientIp(headers: Headers): string | null {
  return getIP(headers, { advanced: { ipAddress: clientIpOptions } });
}
