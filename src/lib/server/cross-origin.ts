const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Whether a request authenticated by the session cookie must be refused as a
 * cross-origin write.
 *
 * SvelteKit's CSRF check covers only form content types. The API routes read
 * JSON without looking at Content-Type, so a page on another origin could send
 * a body with no content type, which needs no preflight and passes that check,
 * and the browser would attach the session cookie. SameSite=Lax stops other
 * sites, not a same-site origin, and tenant applications are served from
 * hostnames that may share the control plane's registrable domain.
 *
 * Browsers send Origin with every cross-origin write, so a mismatch is refused.
 * A request without Origin is not from a page on another origin and is
 * allowed, so scripts that hold a session keep working. Requests authenticated
 * by an API key carry no ambient credential and are not checked here.
 */
export function crossOriginWriteRefused(request: Request, url: URL): boolean {
  if (SAFE_METHODS.has(request.method)) return false;
  const origin = request.headers.get('origin');
  return origin !== null && origin !== url.origin;
}
