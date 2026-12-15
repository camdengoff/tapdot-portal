// Sign-in for the DoorStep portal: email + password, and Sign in with Google.
//
// Nobody can sign up on their own. A person can sign in once their email is an admin
// (ADMIN_EMAILS) or a member of a church. Passwords are set through one-time links that an
// admin or church owner copies from the portal and sends them, which is also how resets work.
// Google sign-in works for the same people, with no link needed.
import { HttpError, one, run, normEmail } from './db.js';

const SESSION_DAYS = 30;
const LINK_DAYS = 7;
const PBKDF2_ROUNDS = 100000; // the most Cloudflare Workers allow
const COOKIE = 'td_session';

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

export async function hashPassword(password, saltHex) {
  const salt = saltHex || randomHex(16);
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: PBKDF2_ROUNDS }, key, 256);
  return { hash: hex(bits), salt };
}
export function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
export function checkPasswordRules(pw) {
  if (typeof pw !== 'string' || pw.length < 10) throw new HttpError(400, 'Use a password of at least 10 characters.');
  if (pw.length > 200) throw new HttpError(400, 'That password is too long.');
}

// Main admins are set in ADMIN_EMAILS and can't be changed from the portal. Main admins can make
// more admins from the Admin screen (the `admins` table); those can do everything except manage admins.
export const adminEmails = (env) => String(env.ADMIN_EMAILS || '').split(',').map(normEmail).filter(Boolean);
export const isMainAdmin = (env, email) => adminEmails(env).includes(normEmail(email));
export async function isAdmin(d, env, email) {
  if (isMainAdmin(env, email)) return true;
  return !!(await one(d, 'SELECT 1 FROM admins WHERE email = ?', normEmail(email)));
}
// An admin who can still use admin powers: still an admin, has the authenticator app set up, and
// isn't turned off (main admins never are). Checked on every use of an admin app connection.
export async function adminStillOk(d, env, email) {
  if (!(await isAdmin(d, env, email))) return false;
  if (!isMainAdmin(env, email) && (await isDisabled(d, email))) return false;
  return !!(await one(d, 'SELECT 1 FROM admin_2fa WHERE email = ?', normEmail(email)));
}
export async function isDisabled(d, email) {
  return !!(await one(d, 'SELECT 1 FROM account_info WHERE email = ? AND disabled_at IS NOT NULL', normEmail(email)));
}

// The regular sign-in (/app/login.html) is for church members only: being an admin never helps
// there, and never gives admin powers. Admin powers come only from the separate admin sign-in
// (adminauth.js: password or Google, plus a code from an authenticator app). An account an admin
// turned off can't use either. Main admins can never be turned off (so nobody gets locked out).
export async function mayUsePortal(d, env, email) {
  if (!isMainAdmin(env, email) && (await isDisabled(d, email))) return false;
  return !!(await one(d, 'SELECT 1 FROM members WHERE email = ? LIMIT 1', email));
}
// Has any way in at all: a church, or admin (through the admin sign-in).
export async function hasAnyAccess(d, env, email) {
  if (isMainAdmin(env, email)) return true;
  if (await isDisabled(d, email)) return false;
  return (await isAdmin(d, env, email)) || !!(await one(d, 'SELECT 1 FROM members WHERE email = ? LIMIT 1', email));
}
const OFF = 'This account has been turned off. Ask your DoorStep admin.';

// Admin screen activity log: who changed what. See admin.js.
export async function log(d, actor, action, target, detail, churchId) {
  try {
    await run(d, 'INSERT INTO audit (at, actor, action, target, church_id, detail) VALUES (?, ?, ?, ?, ?, ?)',
      new Date().toISOString(), actor || '', action, target || '', churchId || '', detail ? String(detail).slice(0, 300) : '');
  } catch (e) { console.error(e); } // the log must never break the action itself
}

// ── Sessions ───────────────────────────────────────────────────────────
// The cookie holds a random token; the database only keeps its hash.
export function readCookie(request, name) {
  const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]+)').exec(request.headers.get('Cookie') || '');
  return m ? m[1] : '';
}
// `opts.member`: only the regular church sign-in counts, never an admin session (used by the
// Allow screen for connected apps, see oauth.js, so an app never gets admin powers).
export async function currentUser(d, env, request, opts) {
  // An admin session (from the admin sign-in) comes first; see adminauth.js.
  const adminEmail = opts && opts.member ? null : await adminSessionEmail(d, env, request);
  if (adminEmail) {
    const u = await one(d, 'SELECT email, name, pw_hash, google_sub FROM users WHERE email = ?', adminEmail);
    if (u) return { email: u.email, name: u.name, hasPassword: !!u.pw_hash, hasGoogle: !!u.google_sub, admin: true, mainAdmin: isMainAdmin(env, u.email) };
  }
  const token = readCookie(request, COOKIE);
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const s = await one(d, 'SELECT email, expires_at FROM sessions WHERE id = ?', await sha256(token));
  if (!s || s.expires_at < Date.now()) return null;
  if (!(await mayUsePortal(d, env, s.email))) return null;
  const u = await one(d, 'SELECT email, name, pw_hash, google_sub FROM users WHERE email = ?', s.email);
  if (!u) return null;
  return { email: u.email, name: u.name, hasPassword: !!u.pw_hash, hasGoogle: !!u.google_sub, admin: false, mainAdmin: false };
}

// ── Admin sessions (cookie td_admin) ───────────────────────────────────
// Short: 30 minutes without activity, 8 hours at most. SameSite=Strict, so other sites can't use it.
export const ADMIN_COOKIE = 'td_admin';
export const ADMIN_IDLE = 30 * 60 * 1000;
export const ADMIN_MAX = 8 * 3600 * 1000;
export async function adminSessionEmail(d, env, request) {
  const token = readCookie(request, ADMIN_COOKIE);
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const id = await sha256(token);
  const s = await one(d, 'SELECT email, expires_at, last_seen FROM admin_sessions WHERE id = ?', id);
  const t = Date.now();
  if (!s || s.expires_at < t || s.last_seen + ADMIN_IDLE < t) {
    if (s) await run(d, 'DELETE FROM admin_sessions WHERE id = ?', id);
    return null;
  }
  // Still an admin, still has two-step sign-in, and not turned off?
  if (!(await isAdmin(d, env, s.email)) || (!isMainAdmin(env, s.email) && (await isDisabled(d, s.email))) ||
      !(await one(d, 'SELECT 1 FROM admin_2fa WHERE email = ?', s.email))) {
    await run(d, 'DELETE FROM admin_sessions WHERE id = ?', id);
    return null;
  }
  if (t - s.last_seen > 60000) await run(d, 'UPDATE admin_sessions SET last_seen = ? WHERE id = ?', t, id);
  return s.email;
}
export async function startAdminSession(d, email, how) {
  const token = randomHex(32);
  const t = Date.now();
  await run(d, 'DELETE FROM admin_sessions WHERE expires_at < ? OR last_seen < ?', t, t - ADMIN_IDLE);
  await run(d, 'INSERT INTO admin_sessions (id, email, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?)', await sha256(token), email, t, t, t + ADMIN_MAX);
  await run(d, 'INSERT INTO account_info (email, last_login_at, last_login_how) VALUES (?, ?, ?) ON CONFLICT (email) DO UPDATE SET last_login_at = excluded.last_login_at, last_login_how = excluded.last_login_how', email, new Date(t).toISOString(), 'admin');
  await log(d, email, 'admin.signin', email, how);
  return ADMIN_COOKIE + '=' + token + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + ADMIN_MAX / 1000;
}
export async function endAdminSession(d, request) {
  const token = readCookie(request, ADMIN_COOKIE);
  if (token) await run(d, 'DELETE FROM admin_sessions WHERE id = ?', await sha256(token));
  return ADMIN_COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0';
}
export { sha256, randomHex };
// `how` (password, google, link, setup) marks a real sign-in: it's shown on the Admin screen.
export async function startSession(d, email, how) {
  const token = randomHex(32);
  if (how) {
    await run(d, 'INSERT INTO account_info (email, last_login_at, last_login_how) VALUES (?, ?, ?) ON CONFLICT (email) DO UPDATE SET last_login_at = excluded.last_login_at, last_login_how = excluded.last_login_how', email, new Date().toISOString(), how);
    await log(d, email, 'signin', email, how);
  }
  const expires = Date.now() + SESSION_DAYS * 864e5;
  await run(d, 'DELETE FROM sessions WHERE expires_at < ?', Date.now());
  await run(d, 'INSERT INTO sessions (id, email, expires_at) VALUES (?, ?, ?)', await sha256(token), email, expires);
  return COOKIE + '=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + SESSION_DAYS * 86400;
}
export async function endSession(d, request) {
  const token = readCookie(request, COOKIE);
  if (token) await run(d, 'DELETE FROM sessions WHERE id = ?', await sha256(token));
  return COOKIE + '=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
}
async function ensureUser(d, email) {
  await run(d, 'INSERT OR IGNORE INTO users (email, created_at) VALUES (?, ?)', email, new Date().toISOString());
}

// ── Passwords ──────────────────────────────────────────────────────────
const MAX_FAILS = 10;
const FAIL_WINDOW = 15 * 60 * 1000;
// `admin` (from api.js): { start(email) → step 2 info or null, failed(email) }. An admin's right
// password goes on to the authenticator code instead of a session (adminauth.js).
export async function passwordLogin(d, env, emailIn, password, admin) {
  const email = normEmail(emailIn);
  const wrong = new HttpError(401, 'That email and password don’t match.');
  if (!email || typeof password !== 'string' || !password) throw wrong;
  await run(d, 'DELETE FROM login_fails WHERE at < ?', Date.now() - FAIL_WINDOW);
  const fails = await one(d, 'SELECT COUNT(*) AS n FROM login_fails WHERE email = ?', email);
  if (fails && fails.n >= MAX_FAILS) throw new HttpError(429, 'Too many tries. Wait 15 minutes, or ask for a new password link.');
  const u = await one(d, 'SELECT email, pw_hash, pw_salt FROM users WHERE email = ?', email);
  const ok = u && u.pw_hash && sameString((await hashPassword(password, u.pw_salt)).hash, u.pw_hash);
  if (ok && !isMainAdmin(env, email) && (await isDisabled(d, email))) throw new HttpError(403, OFF);
  if (admin && (await isAdmin(d, env, email))) {
    if (ok) {
      const step2 = await admin.start(email);
      if (step2) { await run(d, 'DELETE FROM login_fails WHERE email = ?', email); return step2; }
    } else {
      await admin.failed(email);
    }
  }
  if (!ok || !(await mayUsePortal(d, env, email))) {
    await run(d, 'INSERT INTO login_fails (email, at) VALUES (?, ?)', email, Date.now());
    if (u && !u.pw_hash) throw new HttpError(401, 'This account has no password yet. Use Sign in with Google, or ask for a password link.');
    throw wrong;
  }
  await run(d, 'DELETE FROM login_fails WHERE email = ?', email);
  return startSession(d, email, 'password');
}
export async function setPassword(d, email, password) {
  checkPasswordRules(password);
  await ensureUser(d, email);
  const { hash, salt } = await hashPassword(password);
  await run(d, 'UPDATE users SET pw_hash = ?, pw_salt = ? WHERE email = ?', hash, salt, email);
  // Signing out everywhere else is the safe default after a password change.
  await run(d, 'DELETE FROM sessions WHERE email = ?', email);
  await run(d, 'DELETE FROM admin_sessions WHERE email = ?', email);
  await endAppAccess(d, email);
}
// Disconnects every app (Claude etc.) connected to this account; see oauth.js.
export async function endAppAccess(d, email) {
  await d.batch([
    d.prepare('DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE email = ?)').bind(email),
    d.prepare('DELETE FROM oauth_codes WHERE grant_id IN (SELECT id FROM oauth_grants WHERE email = ?)').bind(email),
    d.prepare('DELETE FROM oauth_admin_grants WHERE email = ?').bind(email),
    d.prepare('DELETE FROM oauth_grants WHERE email = ?').bind(email),
  ]);
}
export async function verifyPassword(d, email, password) {
  const u = await one(d, 'SELECT pw_hash, pw_salt FROM users WHERE email = ?', email);
  return !!(u && u.pw_hash && sameString((await hashPassword(String(password || ''), u.pw_salt)).hash, u.pw_hash));
}

// ── One-time password links ────────────────────────────────────────────
export async function makeLink(d, request, email) {
  const token = randomHex(24);
  await run(d, 'DELETE FROM links WHERE expires_at < ? OR email = ?', Date.now(), email);
  await run(d, 'INSERT INTO links (id, email, expires_at) VALUES (?, ?, ?)', await sha256(token), email, Date.now() + LINK_DAYS * 864e5);
  return new URL('/app/login.html#set=' + token, request.url).href;
}
export async function readLink(d, token) {
  if (!/^[0-9a-f]{48}$/.test(token || '')) return null;
  const l = await one(d, 'SELECT email, expires_at FROM links WHERE id = ?', await sha256(token));
  return l && l.expires_at > Date.now() ? l.email : null;
}
export async function useLink(d, env, token, password, name) {
  const email = await readLink(d, token);
  if (!email) throw new HttpError(400, 'This link has expired or was already used. Ask for a new one.');
  if (!isMainAdmin(env, email) && (await isDisabled(d, email))) throw new HttpError(403, OFF);
  if (!(await hasAnyAccess(d, env, email))) throw new HttpError(403, 'This email no longer has access to any church.');
  await setPassword(d, email, password);
  if (name) await run(d, 'UPDATE users SET name = ? WHERE email = ?', String(name).slice(0, 80), email);
  await run(d, 'DELETE FROM links WHERE email = ?', email);
  // An admin with no church has nothing at the regular sign-in: they go on to the admin sign-in.
  if (!(await mayUsePortal(d, env, email))) return null;
  return startSession(d, email, 'link');
}

// ── Sign in with Google (OpenID Connect, authorization code flow) ──────
export const googleEnabled = (env) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
const googleRedirect = (request) => new URL('/api/auth/google/callback', request.url).href;

// `admin` = the admin sign-in page's Google button: the state starts with 'a', and the callback hands
// the verified email to the admin sign-in (adminauth.js) instead of starting a regular session.
export function googleStart(env, request, admin) {
  if (!googleEnabled(env)) throw new HttpError(404, 'Google sign-in is not set up.');
  const state = (admin ? 'a' : 'u') + randomHex(16);
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: googleRedirect(request), response_type: 'code',
    scope: 'openid email profile', state, prompt: 'select_account',
  });
  return new Response(null, { status: 302, headers: {
    Location: u.href,
    'Set-Cookie': 'td_gstate=' + state + '; Path=/api/auth/google; HttpOnly; Secure; SameSite=Lax; Max-Age=600',
  } });
}

export async function googleCallback(d, env, request, onAdmin) {
  const url = new URL(request.url);
  const back = (msg) => new Response(null, { status: 302, headers: {
    Location: '/app/login.html#error=' + encodeURIComponent(msg),
    'Set-Cookie': 'td_gstate=; Path=/api/auth/google; Max-Age=0',
  } });
  if (!googleEnabled(env)) return back('Google sign-in is not set up.');
  const state = url.searchParams.get('state');
  if (!state || state !== readCookie(request, 'td_gstate')) return back('Google sign-in timed out. Please try again.');
  const code = url.searchParams.get('code');
  if (!code) return back('Google sign-in was cancelled.');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: googleRedirect(request), grant_type: 'authorization_code' }),
  });
  if (!r.ok) return back('Google sign-in failed. Please try again.');
  const tok = await r.json();
  // The ID token came straight from Google over HTTPS, so its claims can be read without
  // checking the signature (OpenID Connect Core 3.1.3.7); the audience is still checked.
  let claims;
  try {
    const part = tok.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part), (c) => c.charCodeAt(0))));
  } catch (e) { return back('Google sign-in failed. Please try again.'); }
  if (claims.aud !== env.GOOGLE_CLIENT_ID || !/^(https:\/\/)?accounts\.google\.com$/.test(claims.iss) || claims.exp * 1000 < Date.now()) return back('Google sign-in failed. Please try again.');
  if (!claims.email || claims.email_verified !== true) return back('Your Google account’s email is not verified.');
  const email = normEmail(claims.email);
  // Admins (from any Google button) go on to the authenticator code.
  if (state[0] === 'a' || (await isAdmin(d, env, email))) {
    const u = await one(d, 'SELECT google_sub FROM users WHERE email = ?', email);
    const sameGoogle = !(u && u.google_sub && u.google_sub !== claims.sub);
    const res = await onAdmin(request, email, sameGoogle);
    res.headers.append('Set-Cookie', 'td_gstate=; Path=/api/auth/google; Max-Age=0');
    return res;
  }
  if (!isMainAdmin(env, email) && (await isDisabled(d, email))) return back(OFF);
  if (!(await mayUsePortal(d, env, email))) return back(email + ' hasn’t been added to a church yet. Ask whoever runs your church’s pages to add you.');
  const u = await one(d, 'SELECT google_sub FROM users WHERE email = ?', email);
  if (u && u.google_sub && u.google_sub !== claims.sub) return back('A different Google account is linked to ' + email + '.');
  await ensureUser(d, email);
  await run(d, "UPDATE users SET google_sub = ?, name = CASE WHEN name = '' THEN ? ELSE name END WHERE email = ?", claims.sub, String(claims.name || '').slice(0, 80), email);
  const cookie = await startSession(d, email, 'google');
  const h = new Headers({ Location: '/app/' });
  h.append('Set-Cookie', cookie);
  h.append('Set-Cookie', 'td_gstate=; Path=/api/auth/google; Max-Age=0');
  return new Response(null, { status: 302, headers: h });
}
