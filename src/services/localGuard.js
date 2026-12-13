// Who may talk to the app. It runs shell commands, edits files, reads mail and spends API keys, with
// no login: what keeps it the user's is that only the user's own browser reaches it.
//
//   1. Bind to 127.0.0.1 (config.host; HOST=0.0.0.0 opts out): other machines cannot connect.
//   2. Host check (DNS rebinding): a website can point its own name at 127.0.0.1 and then read the
//      app's answers as same-origin. Requests whose Host is not a loopback name are refused — while
//      the app is bound to loopback; HOST opened to the network turns this check off.
//   3. Origin check (cross-site requests): any website can POST a form to localhost; express parses
//      it (urlencoded). A request that changes something (not GET/HEAD/OPTIONS) is refused when the
//      browser says it comes from another site. The app's pages and applets (same origin) and
//      local scripts (no Origin header) pass.
//   4. WebSocket (browser bridge): any page in the user's browser connects from loopback, so a
//      website could pose as the Browser Search extension. Only an extension origin (or none:
//      a local script) may connect.
//
// Added 2026-12-13 with the Models menu (step 8): the keys in .models made the old "it is only on
// my machine" assumption worth checking. Pure; tests in test/localGuard.test.js.

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** `localhost`, `x.localhost`, `127.0.0.1` (any 127/8), `[::1]`, `::1` — with or without a port. Pure. */
export function isLoopbackName(host) {
  let h = String(host || '').trim().toLowerCase();
  if (!h) return false;
  if (h.startsWith('[')) h = h.slice(1, h.indexOf(']'));          // [::1]:3000
  else if (h.split(':').length === 2) h = h.split(':')[0];          // localhost:3000
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** The `host:port` of an Origin header value; null for `null`, a bad value or a non-web scheme. Pure. */
function originHost(origin) {
  try {
    const u = new URL(origin);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host.toLowerCase() : null;
  } catch { return null; }
}

/**
 * Why a request must be refused, or null. req: { method, headers: { host, origin, 'sec-fetch-site' } }.
 * bindHost: the address the server listens on (config.host). Pure.
 */
export function requestProblem(req, { bindHost = '127.0.0.1' } = {}) {
  const host = String(req.headers?.host || '').toLowerCase();
  if (isLoopbackName(bindHost) && !isLoopbackName(host)) {
    return `This app answers only on localhost, not "${host || '(no Host)'}". To reach it from other machines, start it with HOST=0.0.0.0.`;
  }
  if (SAFE_METHODS.has(String(req.method).toUpperCase())) return null;
  const origin = req.headers?.origin;
  if (origin !== undefined) {
    if (originHost(origin) !== host) return `Refused a request from another site (${origin}).`;
  } else if (req.headers?.['sec-fetch-site'] === 'cross-site') {
    return 'Refused a request from another site.';
  }
  return null;
}

/** Express middleware: 403 with the reason. */
export function localGuard({ bindHost } = {}) {
  return (req, res, next) => {
    const problem = requestProblem(req, { bindHost });
    if (!problem) return next();
    console.warn(`[guard] ${req.method} ${req.originalUrl}: ${problem}`);
    res.status(403).json({ error: problem });
  };
}

/** Whether a WebSocket handshake with this Origin may open: an extension or a local script, not a web page. Pure. */
export function webSocketOriginAllowed(origin) {
  if (origin === undefined || origin === '') return true;
  return /^(chrome|moz|safari-web)-extension:\/\//i.test(String(origin));
}
