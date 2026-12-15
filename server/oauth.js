// Connecting Claude (or another MCP app) to a DoorStep account: a small OAuth 2.1 server for the
// MCP connector at /mcp (see mcp.js). How it fits together:
//
//   /.well-known/oauth-protected-resource    tells the app where to sign in (RFC 9728)
//   /.well-known/oauth-authorization-server  the endpoints below (RFC 8414)
//   /oauth/register                          the app registers itself (RFC 7591, public clients only)
//   /oauth/authorize                         the person signs in to the portal as usual and clicks Allow
//   /oauth/token                             code (with PKCE S256) → tokens; refresh tokens rotate
//   /oauth/revoke                            the app can hand a token back (RFC 7009)
//
// Security choices:
// - Only these redirect addresses can register: Claude's own callback (claude.ai / claude.com) and
//   loopback addresses on any port (Claude Code). So a code can never be sent to another website.
// - The Allow screen needs a portal sign-in. With the regular sign-in, the app gets what the person
//   has as a church member (owner, editor or stats only). An admin can instead connect from an admin
//   session (password or Google plus an authenticator code, see adminauth.js); that connection can
//   work on every church's pages, but still never reaches the Admin screen, people, connect card
//   answers or deleting. It's checked on every use (still an admin, authenticator still set up).
// - Access tokens last 1 hour, refresh tokens 60 days (14 for admin connections) and change on every
//   use. Only hashes are kept.
// - Each person can see and disconnect their apps (Account → Connected apps). Signing out
//   everywhere, a password change, or an admin turning the account off disconnects them too.
import { HttpError, one, all, run, normEmail } from './db.js';
import * as auth from './auth.js';
import { trace } from './trace.js';

const ACCESS_TTL = 3600 * 1000;
const REFRESH_TTL = 60 * 864e5;
const ADMIN_REFRESH_TTL = 14 * 864e5;
const CODE_TTL = 10 * 60 * 1000;
const SCOPE = 'pages';

const noStore = { 'Cache-Control': 'no-store', 'Pragma': 'no-cache' };
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Protocol-Version', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const jsonOut = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, noStore, cors, extra),
});
const oauthError = (error, description, status = 400) => jsonOut({ error, error_description: description }, status);

export const resourceUrl = (origin) => origin + '/mcp';
export const metadataUrl = (origin) => origin + '/.well-known/oauth-protected-resource';

// ── Discovery ──────────────────────────────────────────────────────────
export function wellKnown(request) {
  const url = new URL(request.url);
  const origin = url.origin;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const p = url.pathname.replace(/\/+$/, '');
  if (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp') {
    return jsonOut({
      resource: resourceUrl(origin),
      authorization_servers: [origin],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'DoorStep',
      resource_documentation: origin + '/help/claude-connector',
    }, 200, { 'Cache-Control': 'public, max-age=300' });
  }
  if (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/oauth-authorization-server/mcp' || p === '/.well-known/openid-configuration') {
    return jsonOut({
      issuer: origin,
      authorization_endpoint: origin + '/oauth/authorize',
      token_endpoint: origin + '/oauth/token',
      registration_endpoint: origin + '/oauth/register',
      revocation_endpoint: origin + '/oauth/revoke',
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE, 'offline_access'],
      authorization_response_iss_parameter_supported: true,
      service_documentation: origin + '/help/claude-connector',
    }, 200, { 'Cache-Control': 'public, max-age=300' });
  }
  return jsonOut({ error: 'not_found' }, 404);
}

// ── Which redirect addresses an app may use ────────────────────────────
const FIXED_REDIRECTS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];
function loopback(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' && (x.hostname === 'localhost' || x.hostname === '127.0.0.1' || x.hostname === '[::1]') && !x.username && !x.password && !x.hash;
  } catch (e) { return false; }
}
const allowedRedirect = (u) => typeof u === 'string' && u.length <= 500 && (FIXED_REDIRECTS.includes(u) || loopback(u));
// Loopback redirects match whatever port the app picked this time (RFC 8252 7.3).
function redirectMatches(registered, given) {
  if (registered.includes(given)) return true;
  if (!loopback(given)) return false;
  const g = new URL(given);
  return registered.some((r) => {
    if (!loopback(r)) return false;
    const x = new URL(r);
    return x.hostname === g.hostname && x.pathname === g.pathname && x.search === g.search;
  });
}
const redirectHost = (u) => { try { const x = new URL(u); return loopback(u) ? 'this computer (' + x.hostname + ')' : x.host; } catch (e) { return '?'; } };

// ── Registration (RFC 7591) ────────────────────────────────────────────
async function register(d, request) {
  let b;
  try { b = await request.json(); } catch (e) { return oauthError('invalid_client_metadata', 'Send the registration as JSON.'); }
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
  if (!uris.length || uris.length > 10) return oauthError('invalid_redirect_uri', 'Give one to ten redirect_uris.');
  const bad = uris.find((u) => !allowedRedirect(u));
  if (bad) return oauthError('invalid_redirect_uri', 'DoorStep only connects to Claude (https://claude.ai/api/mcp/auth_callback) and apps on this computer (http://localhost or http://127.0.0.1). Not allowed: ' + String(bad).slice(0, 200));
  const method = b.token_endpoint_auth_method || 'none';
  if (method !== 'none') return oauthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") can register.');
  const grants = b.grant_types || ['authorization_code', 'refresh_token'];
  if (!Array.isArray(grants) || grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) return oauthError('invalid_client_metadata', 'Only authorization_code and refresh_token grants are supported.');
  const name = String(b.client_name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60) || 'An app';
  const id = 'dsc_' + auth.randomHex(16);
  const t = Date.now();
  // Registrations nobody ever finished connecting are dropped after a day.
  await run(d, 'DELETE FROM oauth_clients WHERE created_at < ? AND id NOT IN (SELECT client_id FROM oauth_grants)', t - 864e5);
  // Each new connection registers once; far more than this in an hour is someone filling the table.
  if ((await one(d, 'SELECT COUNT(*) AS n FROM oauth_clients WHERE created_at > ?', t - 3600e3)).n >= 300) return oauthError('temporarily_unavailable', 'Too many new connections right now. Try again in an hour.', 429);
  await run(d, 'INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)', id, name, JSON.stringify(uris), t);
  return jsonOut({
    client_id: id, client_id_issued_at: Math.floor(t / 1000), client_name: name, redirect_uris: uris,
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
  }, 201);
}

async function clientRow(d, id) {
  if (!/^dsc_[0-9a-f]{32}$/.test(id || '')) return null;
  const c = await one(d, 'SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?', id);
  if (!c) return null;
  try { c.redirects = JSON.parse(c.redirect_uris) || []; } catch (e) { c.redirects = []; }
  return c;
}
function resourceOk(origin, r) {
  if (!r) return true;
  const want = resourceUrl(origin);
  return r === want || r === want + '/' || r === origin || r === origin + '/';
}

// ── The Allow screen ───────────────────────────────────────────────────
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
};
function page(title, inner, status = 200) {
  return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · DoorStep</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@400;600;700&display=swap">
<style>
:root{--bg:#fdfdfc;--panel:#fff;--text:#262626;--muted:#6b6b6b;--line:#e6e4df;--btn:#cc4410;--orange:#ff5e1f;--green:#15784f;--green-bg:#e9f5ef}
@media (prefers-color-scheme:dark){:root{--bg:#141414;--panel:#1c1c1c;--text:#f2f2f2;--muted:#a3a3a3;--line:#333;--green:#4fd197;--green-bg:#17271f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 'Hanken Grotesk',system-ui,sans-serif;letter-spacing:-.01em}
main{max-width:460px;margin:8vh auto;padding:0 18px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:4px;padding:26px;box-shadow:0 8px 30px rgba(255,94,31,.08)}
.logo{display:flex;align-items:center;gap:8px;font-weight:700;font-size:17px;margin-bottom:18px;letter-spacing:-.02em}
.dot{width:14px;height:14px;border-radius:50%;background:var(--orange);box-shadow:inset 0 0 0 4px var(--orange),inset 0 0 0 7px var(--green)}
h1{font-size:21px;line-height:1.25;margin:0 0 6px;letter-spacing:-.03em}
.muted{color:var(--muted)}.small{font-size:13px}
.to{background:var(--green-bg);border-radius:4px;padding:10px 12px;margin:14px 0;font-size:14px}
.to b{color:var(--green)}
ul{padding-left:20px;margin:8px 0 14px}li{margin:3px 0}
.row{display:flex;gap:10px;margin-top:20px}
button{flex:1;height:40px;border-radius:4px;font:inherit;font-weight:600;cursor:pointer;border:1px solid var(--line);background:var(--panel);color:var(--text)}
button.go{background:var(--btn);border-color:var(--btn);color:#fff}
.warn{border-left:3px solid var(--orange);padding:6px 10px;margin:12px 0;font-size:13px}
a{color:var(--btn)}
</style></head><body><main><div class="card"><div class="logo"><span class="dot"></span>DoorStep</div>${inner}</div></main></body></html>`, { status, headers: PAGE_HEADERS });
}
const errorPage = (msg) => page('Can’t connect', `<h1>This app can’t connect</h1><p class="muted">${esc(msg)}</p><p class="small muted">Try removing the connector in Claude and adding it again.</p>`, 400);

function backTo(redirectUri, params) {
  const u = new URL(redirectUri);
  for (const k in params) if (params[k] != null) u.searchParams.set(k, params[k]);
  return new Response(null, { status: 302, headers: Object.assign({ Location: u.href }, noStore) });
}

// Checks every authorize parameter. Problems with the app or its redirect address are shown here
// (never sent anywhere); other problems go back to the app as an OAuth error.
async function readAuthorize(d, origin, q) {
  const client = await clientRow(d, q.client_id);
  if (!client) return { fail: errorPage('DoorStep doesn’t know this app. It may have been registered too long ago.') };
  const redirect = q.redirect_uri || (client.redirects.length === 1 ? client.redirects[0] : '');
  if (!redirect || !redirectMatches(client.redirects, redirect)) return { fail: errorPage('The app asked to send you back to an address it didn’t register.') };
  const err = (e, desc) => ({ fail: backTo(redirect, { error: e, error_description: desc, state: q.state, iss: origin }) });
  if (q.response_type !== 'code') return err('unsupported_response_type', 'Only response_type=code is supported.');
  if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge || '')) return err('invalid_request', 'PKCE with S256 is required.');
  if (!resourceOk(origin, q.resource)) return err('invalid_target', 'This server only issues tokens for ' + resourceUrl(origin) + '.');
  return { client, redirect };
}

const FIELDS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

// The sign-in page, coming back here afterwards (login.js picks up #next). Admins sign in there too.
const adminSignIn = (url) => '/app/login?next=' + encodeURIComponent(url.pathname + url.search);
// The admin session cookie is SameSite=Strict, so it isn't sent when Claude opens this page from
// claude.ai. This page reloads itself once (a same-site navigation) so the cookie comes along.
const bounce = (url) => new Response(`<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${esc(url.pathname + url.search)}"><title>DoorStep</title><p style="font-family:system-ui;margin:40px">Opening DoorStep…</p>`, { headers: PAGE_HEADERS });

async function authorizeGet(d, env, request) {
  const url = new URL(request.url);
  const q = {};
  for (const k of FIELDS) q[k] = url.searchParams.get(k) || '';
  const r = await readAuthorize(d, url.origin, q);
  if (r.fail) { await trace(d, request, 'authorize', 'bad request: ' + r.fail.status + ' params=' + FIELDS.filter((k) => q[k]).join(',')); return r.fail; }
  const pass = url.searchParams.get('ticket') || '';
  const got = pass ? await readTicket(d, env, pass, false, q) : null;
  const tk = got && got.email && !got.why ? got : null;
  const site = request.headers.get('Sec-Fetch-Site') || '';
  if (!tk && !pass && site === 'cross-site') { await trace(d, request, 'authorize', 'bounce (cross-site)'); return bounce(url); }
  const adminEmail = tk ? (tk.admin ? tk.email : null) : await auth.adminSessionEmail(d, env, request);
  const user = tk ? (tk.admin ? null : { email: tk.email }) : adminEmail ? null : await auth.currentUser(d, env, request, { member: true });
  if (!adminEmail && !user) {
    // Sign in to the portal first, then come back here (login.js and portal.js pick up #next).
    // Coming back here after signing in and still not known: say why on the sign-in page, and log it.
    const cookies = request.headers.get('Cookie') || '';
    const why = got && got.why ? got.why : site === 'same-origin' ? (/td_(session|admin)=/.test(cookies) ? 'cookie-not-accepted' : 'no-cookie') : '';
    await trace(d, request, 'authorize', 'not signed in → sign-in page' + (why ? ' why=' + why : '') + ' ticket=' + (pass ? (got && got.why) || 'ok?' : 'none'));
    if (why) await auth.log(d, (got && got.email) || '', 'app.connect.fail', (got && got.email) || '', why + ' · ' + (site || 'no fetch-site') + ' · ' + String(request.headers.get('User-Agent') || '').slice(0, 120));
    const back = new URLSearchParams({ q: url.pathname + url.search.replace(/&ticket=[0-9a-f]*/, '') });
    return new Response(null, { status: 302, headers: Object.assign({ Location: '/app/login?next=' + encodeURIComponent(back.get('q')) + (why ? '&why=' + why : '') }, noStore) });
  }
  const email = adminEmail || user.email;
  await trace(d, request, 'authorize', 'Allow screen (' + (adminEmail ? 'admin' : 'member') + ', via ' + (tk ? 'pass' : 'cookie') + ')');
  const hidden = FIELDS.map((k) => `<input type="hidden" name="${k}" value="${esc(q[k])}">`).join('') + (tk ? `<input type="hidden" name="ticket" value="${esc(pass)}">` : '');
  const local = loopback(r.redirect);
  const head = `
<p class="muted small">Signed in as ${esc(email)}${adminEmail ? ' · <b>admin</b>' : ''} · <a href="/app/login.html">not you?</a></p>
<div class="to">After you allow it, you’ll be sent back to <b>${esc(redirectHost(r.redirect))}</b>.</div>
${local ? '<div class="warn">This connection goes to an app running on this computer, such as Claude Code. Only allow it if you just started it yourself.</div>' : ''}`;
  const buttons = (access) => `<form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="access" value="${access}">
<div class="row"><button type="submit" name="decision" value="deny">Cancel</button><button class="go" type="submit" name="decision" value="allow">Allow</button></div>
</form>`;
  if (adminEmail) {
    const n = (await one(d, 'SELECT COUNT(*) AS n FROM churches')).n;
    return page('Connect ' + r.client.name, `
<h1>Let ${esc(r.client.name)} work on every church’s pages?</h1>${head}
<p>You signed in as an admin, so it will be able to, for <b>all ${n} ${n === 1 ? 'church' : 'churches'}</b>:</p>
<ul>
<li>See pages and their tap stats</li>
<li>Make new pages and edit drafts</li>
<li>Publish pages to churches’ websites</li>
</ul>
<p class="small muted">It can’t use the Admin screen, change people or roles, see connect card answers, or delete anything. This connection needs your admin sign-in again after 14 days, and stops working if you stop being an admin. Disconnect it any time under Account → Connected apps.</p>
${buttons('admin')}`);
  }
  const churches = await all(d, 'SELECT c.name, m.role FROM members m JOIN churches c ON c.id = m.church_id WHERE m.email = ? ORDER BY c.name', user.email);
  const roleName = { owner: 'owner', editor: 'editor', viewer: 'stats only' };
  const isAdmin = await auth.adminStillOk(d, env, user.email);
  return page('Connect ' + r.client.name, `
<h1>Let ${esc(r.client.name)} work on your DoorStep pages?</h1>${head}
<p>It will be able to, for ${churches.length === 1 ? 'your church' : 'your churches'} (${churches.map((c) => esc(c.name) + ' <span class="muted">(' + esc(roleName[c.role] || c.role) + ')</span>').join(', ') || 'none yet'}):</p>
<ul>
<li>See your pages and their tap stats</li>
<li>Make new pages and edit drafts</li>
<li>Publish pages to your website</li>
</ul>
<p class="small muted">It can only do what you can do (stats only stays stats only). It can’t see connect card answers, change who has access, delete pages, or use admin powers. You can disconnect it any time in the portal under Account → Connected apps.</p>
${isAdmin ? `<div class="to">You’re a DoorStep admin. <a href="${esc(adminSignIn(url))}">Connect with admin access instead</a> to let it work on every church (needs your authenticator code).</div>` : ''}
${buttons('member')}`);
}

async function authorizePost(d, env, request) {
  const url = new URL(request.url);
  // Only this page's own form may say Allow (on top of the SameSite cookie and no framing).
  const origin = request.headers.get('Origin');
  const site = request.headers.get('Sec-Fetch-Site');
  if (site ? site !== 'same-origin' : (origin && origin !== url.origin)) return errorPage('That request didn’t come from DoorStep.');
  const form = await request.formData();
  const q = {};
  for (const k of FIELDS) q[k] = String(form.get(k) || '');
  const r = await readAuthorize(d, url.origin, q);
  if (r.fail) return r.fail;
  let asAdmin = form.get('access') === 'admin';
  let email = null;
  const tk = form.get('ticket') ? await readTicket(d, env, String(form.get('ticket')), true, q) : null;
  if (tk) { email = tk.email; asAdmin = tk.admin; }
  // Without a pass: admin access needs a live admin session right now (code within the last 30 minutes of use).
  else email = asAdmin ? await auth.adminSessionEmail(d, env, request) : ((await auth.currentUser(d, env, request, { member: true })) || {}).email;
  await trace(d, request, 'allow-post', (email ? 'known' : 'unknown') + ' decision=' + form.get('decision') + ' pass=' + (form.get('ticket') ? (tk ? 'ok' : 'bad') : 'none'));
  if (!email) return new Response(null, { status: 303, headers: { Location: adminSignIn(new URL('/oauth/authorize?' + new URLSearchParams(q), url)) } });
  if (form.get('decision') !== 'allow') return backTo(r.redirect, { error: 'access_denied', error_description: 'You chose not to connect.', state: q.state, iss: url.origin });
  const t = Date.now();
  const grant = 'g_' + auth.randomHex(12);
  // One connection per app per person: connecting again replaces the old one. (Claude registers
  // itself afresh each time it connects, so the same app is matched by its name too.)
  const old = await all(d, 'SELECT id FROM oauth_grants WHERE email = ? AND (client_id = ? OR client_name = ?)', email, r.client.id, r.client.name);
  for (const g of old) await dropGrant(d, g.id);
  await run(d, 'INSERT INTO oauth_grants (id, client_id, client_name, email, created_at, last_used) VALUES (?, ?, ?, ?, ?, ?)', grant, r.client.id, r.client.name, email, t, t);
  if (asAdmin) await run(d, 'INSERT INTO oauth_admin_grants (grant_id, email) VALUES (?, ?)', grant, email);
  const code = auth.randomHex(32);
  await run(d, 'DELETE FROM oauth_codes WHERE expires_at < ?', t);
  await run(d, 'INSERT INTO oauth_codes (id, grant_id, redirect_uri, challenge, expires_at) VALUES (?, ?, ?, ?, ?)', await auth.sha256(code), grant, q.redirect_uri || r.redirect, q.code_challenge, t + CODE_TTL);
  await auth.log(d, email, asAdmin ? 'app.connect.admin' : 'app.connect', email, r.client.name + (asAdmin ? ' (admin access)' : '') + ' → ' + redirectHost(r.redirect));
  return backTo(r.redirect, { code, state: q.state, iss: url.origin });
}

// ── Tokens ─────────────────────────────────────────────────────────────
async function dropGrant(d, id) {
  await d.batch([
    d.prepare('DELETE FROM oauth_tokens WHERE grant_id = ?').bind(id),
    d.prepare('DELETE FROM oauth_codes WHERE grant_id = ?').bind(id),
    d.prepare('DELETE FROM oauth_admin_grants WHERE grant_id = ?').bind(id),
    d.prepare('DELETE FROM oauth_grants WHERE id = ?').bind(id),
  ]);
}
const isAdminGrant = async (d, id) => !!(await one(d, 'SELECT 1 FROM oauth_admin_grants WHERE grant_id = ?', id));
// May this connection still be used? Admin connections: still an admin with an authenticator.
const grantOk = async (d, env, grantId, email) => ((await isAdminGrant(d, grantId)) ? auth.adminStillOk(d, env, email) : auth.mayUsePortal(d, env, email));
async function issue(d, grantId, refreshLeft) {
  const access = 'dsa_' + auth.randomHex(32);
  const refresh = 'dsr_' + auth.randomHex(32);
  const t = Date.now();
  // Admin connections end 14 days after the admin signed in; refreshing doesn't extend that.
  const refreshUntil = refreshLeft || t + ((await isAdminGrant(d, grantId)) ? ADMIN_REFRESH_TTL : REFRESH_TTL);
  await d.batch([
    d.prepare('DELETE FROM oauth_tokens WHERE expires_at < ?').bind(t),
    d.prepare('INSERT INTO oauth_tokens (id, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)').bind(await auth.sha256(access), grantId, 'access', t + ACCESS_TTL),
    d.prepare('INSERT INTO oauth_tokens (id, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)').bind(await auth.sha256(refresh), grantId, 'refresh', refreshUntil),
    d.prepare('UPDATE oauth_grants SET last_used = ? WHERE id = ?').bind(t, grantId),
  ]);
  return jsonOut({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: SCOPE });
}
async function b64urlSha256(s) {
  const buf = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function token(d, env, request) {
  const res = await token1(d, env, request.clone ? request.clone() : request);
  let detail = String(res.status);
  try { const j = await res.clone().json(); detail += ' ' + (j.error ? j.error + ': ' + j.error_description : 'tokens issued'); } catch (e) { /* no body */ }
  await trace(d, request, 'token', detail);
  return res;
}
async function token1(d, env, request) {
  const type = request.headers.get('Content-Type') || '';
  let f;
  try { f = type.includes('application/json') ? await request.json() : Object.fromEntries(new URLSearchParams(await request.text())); }
  catch (e) { return oauthError('invalid_request', 'The request could not be read.'); }
  const origin = new URL(request.url).origin;
  if (!resourceOk(origin, f.resource)) return oauthError('invalid_target', 'This server only issues tokens for ' + resourceUrl(origin) + '.');
  const client = await clientRow(d, f.client_id);
  if (!client) return oauthError('invalid_client', 'Unknown client_id.', 401);
  const bad = (msg) => oauthError('invalid_grant', msg);

  if (f.grant_type === 'authorization_code') {
    if (!/^[0-9a-f]{64}$/.test(f.code || '')) return bad('That code is not valid.');
    const id = await auth.sha256(f.code);
    const c = await one(d, 'SELECT c.*, g.client_id, g.email FROM oauth_codes c JOIN oauth_grants g ON g.id = c.grant_id WHERE c.id = ?', id);
    await run(d, 'DELETE FROM oauth_codes WHERE id = ?', id); // single use, whatever happens next
    if (!c || c.expires_at < Date.now()) return bad('That code has expired or was already used.');
    if (c.client_id !== client.id) return bad('That code was given to a different app.');
    if ((f.redirect_uri || c.redirect_uri) !== c.redirect_uri) return bad('redirect_uri doesn’t match.');
    if (typeof f.code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(f.code_verifier) || !auth.sameString(await b64urlSha256(f.code_verifier), c.challenge)) {
      await dropGrant(d, c.grant_id);
      return bad('PKCE check failed.');
    }
    if (!(await grantOk(d, env, c.grant_id, c.email))) { await dropGrant(d, c.grant_id); return bad('This account can’t use DoorStep right now.'); }
    return issue(d, c.grant_id);
  }

  if (f.grant_type === 'refresh_token') {
    if (!/^dsr_[0-9a-f]{64}$/.test(f.refresh_token || '')) return bad('That refresh token is not valid.');
    const id = await auth.sha256(f.refresh_token);
    const r = await one(d, "SELECT t.grant_id, t.expires_at, g.client_id, g.email FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.id = ? AND t.kind = 'refresh'", id);
    if (!r || r.expires_at < Date.now()) return bad('That refresh token has expired or was disconnected. Connect again.');
    if (r.client_id !== client.id) return bad('That refresh token belongs to a different app.');
    if (!(await grantOk(d, env, r.grant_id, r.email))) { await dropGrant(d, r.grant_id); return bad('This account can’t use DoorStep right now.'); }
    await run(d, 'DELETE FROM oauth_tokens WHERE id = ?', id); // rotate: the old one stops working
    return issue(d, r.grant_id, (await isAdminGrant(d, r.grant_id)) ? r.expires_at : 0);
  }
  return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
}

async function revoke(d, request) {
  let f = {};
  try { f = Object.fromEntries(new URLSearchParams(await request.text())); } catch (e) { /* nothing to revoke */ }
  const tok = String(f.token || '');
  if (/^ds[ar]_[0-9a-f]{64}$/.test(tok)) {
    const t = await one(d, 'SELECT grant_id, kind FROM oauth_tokens WHERE id = ?', await auth.sha256(tok));
    // Handing back a refresh token ends the whole connection; an access token just that token.
    if (t && t.kind === 'refresh') await dropGrant(d, t.grant_id);
    else if (t) await run(d, 'DELETE FROM oauth_tokens WHERE id = ?', await auth.sha256(tok));
  }
  return new Response(null, { status: 200, headers: Object.assign({}, noStore, cors) });
}

// /oauth/… requests (see functions/oauth/).
export async function route(d, env, request) {
  const path = new URL(request.url).pathname.replace(/\/+$/, '');
  const M = request.method;
  if (M === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  try {
    if (path === '/oauth/authorize' && M === 'GET') return await authorizeGet(d, env, request);
    if (path === '/oauth/authorize' && M === 'POST') return await authorizePost(d, env, request);
    if (path === '/oauth/register' && M === 'POST') { const res = await register(d, request); await trace(d, request, 'register', String(res.status)); return res; }
    if (path === '/oauth/token' && M === 'POST') return await token(d, env, request);
    if (path === '/oauth/revoke' && M === 'POST') return await revoke(d, request);
    return jsonOut({ error: 'not_found' }, 404);
  } catch (e) {
    if (e instanceof HttpError) return oauthError('invalid_request', e.message, e.status);
    console.error(e);
    return oauthError('server_error', 'Something went wrong on the server.', 500);
  }
}

// ── One-time passes from the sign-in page ─────────────────────────────
// Signing in while connecting (login.js sends connect: true) also returns a pass that login.js adds to
// the Allow screen's address. The Allow screen then knows who signed in even if the browser dropped
// the session cookie. Passes work once, for 10 minutes; admin passes only come after the code.
// A pass only works for the connect request it was made for (same app and PKCE challenge), so a
// copied address can't be used to connect a different app or account.
const bindOf = (clientId, challenge) => auth.sha256('tk:' + String(clientId || '') + '|' + String(challenge || ''));
export async function makeTicket(d, email, admin, next) {
  let q;
  try { q = new URL(String(next || ''), 'https://x').searchParams; } catch (e) { return undefined; }
  if (!q.get('client_id') || !q.get('code_challenge')) return undefined;
  const t = auth.randomHex(32);
  await run(d, 'DELETE FROM oauth_tickets WHERE expires_at < ?', Date.now());
  await run(d, 'INSERT INTO oauth_tickets (id, email, admin, bind, expires_at) VALUES (?, ?, ?, ?, ?)', await auth.sha256(t), normEmail(email), admin ? 1 : 0, await bindOf(q.get('client_id'), q.get('code_challenge')), Date.now() + 10 * 60000);
  return t;
}
// The pass's owner, or { why } saying what was wrong with it (shown on the sign-in page and logged).
async function readTicket(d, env, t, use, q) {
  if (!/^[0-9a-f]{64}$/.test(t || '')) return { why: 'pass-garbled' };
  const id = await auth.sha256(t);
  const r = await one(d, 'SELECT email, admin, bind, expires_at FROM oauth_tickets WHERE id = ?', id);
  if (!r) return { why: 'pass-used-or-unknown' };
  if (r.expires_at < Date.now()) return { why: 'pass-expired' };
  if (!auth.sameString(r.bind, await bindOf(q.client_id, q.code_challenge))) return { why: 'pass-other-request' };
  if (use) await run(d, 'DELETE FROM oauth_tickets WHERE id = ?', id);
  const ok = r.admin ? await auth.adminStillOk(d, env, r.email) : await auth.mayUsePortal(d, env, r.email);
  return ok ? { email: r.email, admin: !!r.admin } : { why: r.admin ? 'not-admin-now' : 'no-church-access', email: r.email };
}

// ── For the MCP endpoint: who does this access token belong to? ────────
export async function tokenUser(d, env, request) {
  const m = /^Bearer\s+(dsa_[0-9a-f]{64})\s*$/i.exec(request.headers.get('Authorization') || '');
  if (!m) return null;
  const t = await one(d, "SELECT t.expires_at, g.id AS grant_id, g.email, g.client_name, g.last_used FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.id = ? AND t.kind = 'access'", await auth.sha256(m[1]));
  if (!t || t.expires_at < Date.now()) return null;
  const email = normEmail(t.email);
  const admin = await isAdminGrant(d, t.grant_id);
  if (!(admin ? await auth.adminStillOk(d, env, email) : await auth.mayUsePortal(d, env, email))) return null;
  if (Date.now() - (t.last_used || 0) > 60000) await run(d, 'UPDATE oauth_grants SET last_used = ? WHERE id = ?', Date.now(), t.grant_id);
  const u = await one(d, 'SELECT name FROM users WHERE email = ?', email);
  return { email, name: (u && u.name) || '', admin, app: t.client_name || 'Claude', grantId: t.grant_id };
}

// ── Account → Connected apps ───────────────────────────────────────────
export async function listApps(d, email) {
  const rows = await all(d, 'SELECT g.id, g.client_name, g.created_at, g.last_used, (a.grant_id IS NOT NULL) AS admin FROM oauth_grants g LEFT JOIN oauth_admin_grants a ON a.grant_id = g.id WHERE g.email = ? ORDER BY g.created_at DESC', email);
  return rows.map((g) => ({ id: g.id, name: g.client_name, admin: !!g.admin, connectedAt: new Date(g.created_at).toISOString(), lastUsed: g.last_used ? new Date(g.last_used).toISOString() : null }));
}
export async function disconnectApp(d, email, id) {
  const g = await one(d, 'SELECT id, client_name FROM oauth_grants WHERE id = ? AND email = ?', String(id || ''), email);
  if (!g) throw new HttpError(404, 'That app isn’t connected.');
  await dropGrant(d, g.id);
  await auth.log(d, email, 'app.disconnect', email, g.client_name);
}
