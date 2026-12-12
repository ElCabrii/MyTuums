/**
 * The one cross-site rule for a cookie-authenticated write, shared by the REST
 * middleware and the Worker's large-upload admission. Browsers attach `Origin`
 * to every cross-site unsafe request; `Sec-Fetch-Site` arrives even when
 * `Origin` is withheld. A non-browser client sends neither and is not a CSRF
 * risk.
 */
export function isCrossSiteWrite(headers: Headers, webOrigin: string): boolean {
  const origin = headers.get("origin");
  if (origin !== null && origin !== webOrigin) return true;
  const fetchSite = headers.get("sec-fetch-site")?.toLowerCase();
  return fetchSite === "cross-site" || fetchSite === "same-site";
}

export const CROSS_SITE_WRITE_MESSAGE = "Cross-origin writes are not allowed.";
