// Database for the DoorStep portal (Cloudflare D1, bound as DB).
// Tables are created on first use, so a new D1 database needs no manual setup.
// Page contents live in KV (bound as PAGES), because D1 rows are capped at about 2 MB and
// pages with uploaded photos can be bigger than that.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    email TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    pw_hash TEXT,
    pw_salt TEXT,
    google_sub TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  // One-time links that let someone set (or reset) their password.
  `CREATE TABLE IF NOT EXISTS links (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS login_fails (
    email TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS churches (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS members (
    church_id TEXT NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'editor',
    added_at TEXT NOT NULL,
    PRIMARY KEY (church_id, email)
  )`,
  `CREATE TABLE IF NOT EXISTS pages (
    church_id TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    draft_at TEXT,
    draft_by TEXT,
    published_at TEXT,
    published_by TEXT,
    PRIMARY KEY (church_id, id)
  )`,
  // Tap stats: one row per page, day, kind ('view' or 'tap') and button label. See stats.js.
  `CREATE TABLE IF NOT EXISTS stats (
    church_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    day TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (church_id, page_id, day, kind, label)
  )`,
  // Connect card answers sent from live pages. See forms.js.
  `CREATE TABLE IF NOT EXISTS responses (
    id TEXT PRIMARY KEY,
    church_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    block_id TEXT NOT NULL DEFAULT '',
    form TEXT NOT NULL DEFAULT '',
    answers TEXT NOT NULL,
    created_at TEXT NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0
  )`,
  'CREATE INDEX IF NOT EXISTS responses_page ON responses (church_id, page_id, created_at)',
  // Recent form sends per visitor (a hash of their IP address and the page), to slow down spam.
  `CREATE TABLE IF NOT EXISTS form_hits (
    id TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS form_hits_id ON form_hits (id)',
  // Starter templates for new pages, edited by admins. See templates.js.
  `CREATE TABLE IF NOT EXISTS templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    descr TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    hidden INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    draft_at TEXT,
    draft_by TEXT
  )`,
  // Each visit and tap with its time, for the activity log (kept 90 days). `visit` is a random id per
  // browser tab, so a visit and its taps can be shown together; nothing identifies the person.
  `CREATE TABLE IF NOT EXISTS events (
    church_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    visit TEXT NOT NULL DEFAULT ''
  )`,
  // Stats links: a read-only page of a church's tap stats (and, if allowed, connect card answers)
  // for churches whose pages someone else edits. One link per church. See shares.js.
  `CREATE TABLE IF NOT EXISTS shares (
    church_id TEXT PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    answers INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    created_by TEXT
  )`,
  // Per-page settings from the page's Settings screen in the portal, as JSON (e.g. {"advanced":true}).
  `CREATE TABLE IF NOT EXISTS page_settings (
    church_id TEXT NOT NULL,
    page_id TEXT NOT NULL,
    data TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (church_id, page_id)
  )`,
  // More admins, made by a main admin (ADMIN_EMAILS) on the Admin screen. See admin.js.
  `CREATE TABLE IF NOT EXISTS admins (
    email TEXT PRIMARY KEY,
    added_at TEXT NOT NULL,
    added_by TEXT
  )`,
  // Per-account details for the Admin screen: last sign-in, and whether an admin turned it off.
  `CREATE TABLE IF NOT EXISTS account_info (
    email TEXT PRIMARY KEY,
    last_login_at TEXT,
    last_login_how TEXT,
    disabled_at TEXT,
    disabled_by TEXT
  )`,
  // Who changed what: accounts, roles, churches, pages, sign-ins (kept 1 year). See admin.js.
  `CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    church_id TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT ''
  )`,
  // Admin sign-in (see adminauth.js): sessions, authenticator-app secrets, half-finished sign-ins,
  // one-time setup codes, and failed tries (by email and by a hash of the IP address).
  `CREATE TABLE IF NOT EXISTS admin_sessions (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS admin_2fa (
    email TEXT PRIMARY KEY,
    secret TEXT NOT NULL,
    last_step INTEGER NOT NULL DEFAULT 0,
    recovery TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS admin_challenges (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    via TEXT NOT NULL,
    pending_secret TEXT,
    tries INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS admin_setup_codes (
    email TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_by TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS admin_fails (
    k TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS admin_fails_k ON admin_fails (k, at)',
  // Connecting Claude (or another MCP app) to someone's account. See oauth.js and mcp.js.
  // Apps register themselves (clients); a person's OK makes a grant ("connected app"), which
  // holds that app's tokens. Codes and tokens are stored only as hashes.
  `CREATE TABLE IF NOT EXISTS oauth_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    redirect_uris TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_grants (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_codes (
    id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_tokens (
    id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  // Connections an admin made from an admin session (password/Google + authenticator code): these
  // reach every church's pages. Still never the Admin screen, people, answers or deleting.
  `CREATE TABLE IF NOT EXISTS oauth_admin_grants (
    grant_id TEXT PRIMARY KEY,
    email TEXT NOT NULL
  )`,
  // One-time passes from the sign-in page to the Allow screen (10 minutes), so connecting doesn't
  // depend on the browser keeping cookies (some in-app browsers don't). See oauth.js.
  `CREATE TABLE IF NOT EXISTS oauth_tickets (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    admin INTEGER NOT NULL DEFAULT 0,
    bind TEXT NOT NULL DEFAULT '',
    expires_at INTEGER NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS oauth_grants_email ON oauth_grants (email)',
  'CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens (grant_id)',
  'CREATE INDEX IF NOT EXISTS admin_sessions_email ON admin_sessions (email)',
  'CREATE INDEX IF NOT EXISTS audit_at ON audit (at)',
  'CREATE INDEX IF NOT EXISTS audit_target ON audit (target, at)',
  'CREATE INDEX IF NOT EXISTS events_page ON events (church_id, page_id, at)',
  'CREATE INDEX IF NOT EXISTS members_email ON members (email)',
  'CREATE INDEX IF NOT EXISTS sessions_email ON sessions (email)',
  'CREATE INDEX IF NOT EXISTS login_fails_email ON login_fails (email)',
];

let ready = null;
export function db(env) {
  if (!env.DB) throw new HttpError(500, 'The portal database is not set up yet: bind a D1 database named DB.');
  if (!env.PAGES) throw new HttpError(500, 'Page storage is not set up yet: bind a KV namespace named PAGES.');
  if (!ready) {
    ready = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).catch((e) => { ready = null; throw e; });
  }
  return ready.then(() => env.DB);
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const now = () => new Date().toISOString();
export const all = async (d, sql, ...args) => (await d.prepare(sql).bind(...args).all()).results || [];
export const one = (d, sql, ...args) => d.prepare(sql).bind(...args).first();
export const run = (d, sql, ...args) => d.prepare(sql).bind(...args).run();

// Lowercase letters, digits and dashes, used for church and page ids in links.
export function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
}
export const isSlug = (s) => /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/.test(s || '');
export const normEmail = (e) => String(e || '').trim().toLowerCase();
export const isEmail = (e) => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(e) && e.length <= 200;
