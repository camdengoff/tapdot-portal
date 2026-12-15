// DoorStep's MCP connector: lets Claude (or another MCP app) see, edit and publish a church's pages
// for a signed-in person. Served at /mcp over MCP's Streamable HTTP transport, answering each
// JSON-RPC request with plain JSON (no streaming, no sessions). Sign-in is OAuth (see oauth.js).
//
// What an app can do is what the person can do as a church member, minus a few things on purpose:
// - Owners and editors: list pages, read and edit drafts, make pages, publish, read tap stats.
// - Stats only: list pages and read tap stats.
// - Admins who connected from an admin session (see oauth.js): the owner/editor tools for every church.
// - Never: admin powers, connect card answers, people/roles, deleting pages or churches.
//
// Edits go through the editor's own schema (editor/schema.js, via td.js): every saved draft is run
// through TD.normalize, and publishing renders the page with TD.render the same way the editor's
// Publish button does. Drafts save like the editor's autosave, so someone with the page open in the
// editor gets the usual "saved this page since you opened it" question.
import { HttpError, now, all, one, run, slugify, isSlug } from './db.js';
import * as auth from './auth.js';
import * as oauth from './oauth.js';
import { trace } from './trace.js';
import * as stats from './stats.js';
import * as templates from './templates.js';
import TD, { render } from './td.js';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_PAGE = 20 * 1024 * 1024;
const VERSION = '1.0.0';

const INSTRUCTIONS = `DoorStep builds mobile landing pages for churches (opened from NFC tap tags and QR codes) and keeps them live on the church's website.

How pages work:
- Each church has pages. Each page has a draft (what people edit) and a live version (what visitors see). Edits only change the draft; visitors see them after publish_page.
- A page's draft is a JSON project: { title, theme, blocks[], sheets[], times[], exp }. Blocks are drawn top to bottom. Call get_block_types to see every block type, its fields and defaults before adding or changing blocks you haven't seen.
- Prefer edit_page (small changes by block id) over save_page (whole project). Read the page first with get_page.
- Text fields marked rich accept: **bold**, *italic*, ==accent color==, [link text](https://…), [[#hex|colored words]], and new lines.
- Colors are hex (#rrggbb or #rrggbbaa). Images are https URLs. Sizes are numbers in px. A range field set to -1 means "use the theme".
- Buttons and tappable things have an action object: { type, ... } where type is none, link (url, newTab), popup (url, title, icon: opens a web page in a pop-up sheet), sheet (sheet: id of one of the page's pop-up menus, or 'feed-<blockId>' / 'invite-<blockId>' / 'form-<blockId>'), file, copy (text, toast), phone (phone), sms (phone, body), email (email, subject, body), scroll (target: a block's anchor), share.
- sheets[] are the page's pop-up menus (title, subtitle, icon, items[] of { icon, iconBg, title, desc, action }).
- times[] are time tabs: alternate versions of the page at certain days/times. A block's hideIn lists the tabs ('normal' or a time id) where it is hidden.
- DoorStep does not process giving: link the church's own giving page.

Be careful:
- Only publish when the person asks you to (or clearly wants the change live). Say what you changed and that it's live, or that it's saved as a draft.
- Keep the church's voice and existing look unless asked to change them. Don't invent facts like service times or addresses.
- Long embedded files (photos/PDFs saved inside the page) show as "[[embedded-file:…]]"; leave those strings as they are and they'll be kept.`;

// ── JSON-RPC over HTTP ─────────────────────────────────────────────────
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Protocol-Version, Mcp-Session-Id', 'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS' };
const out = (data, status = 200, extra = {}) => new Response(data == null ? null : JSON.stringify(data), {
  status, headers: Object.assign(data == null ? {} : { 'Content-Type': 'application/json; charset=utf-8' }, { 'Cache-Control': 'no-store' }, CORS, extra),
});
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id == null ? null : id, error: { code, message } });

// Browsers may only call this from DoorStep itself or Claude (apps like Claude call it from their
// servers, with no Origin). Protects against DNS rebinding; the token protects everything else.
const OK_ORIGINS = ['https://claude.ai', 'https://claude.com'];

export async function handle(d, env, request) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin && !OK_ORIGINS.includes(origin)) return out(rpcError(null, -32600, 'Requests from this site are not allowed.'), 403);

  const user = await oauth.tokenUser(d, env, request);
  if (!user) {
    const hadToken = /^Bearer\s/i.test(request.headers.get('Authorization') || '');
    await trace(d, request, 'mcp', '401 ' + (hadToken ? 'token not accepted' : 'no token') + ' ' + request.method);
    return out(rpcError(null, -32001, 'Sign in to DoorStep to use this connector.'), 401, {
      'WWW-Authenticate': 'Bearer realm="DoorStep", resource_metadata="' + oauth.metadataUrl(url.origin) + '"' + (hadToken ? ', error="invalid_token", error_description="The access token is missing, expired or was disconnected."' : '') + ', scope="pages"',
    });
  }
  if (request.method === 'GET' || request.method === 'DELETE') return out(null, 405, { Allow: 'POST, OPTIONS' });
  if (request.method !== 'POST') return out(null, 405, { Allow: 'POST, OPTIONS' });

  if (+(request.headers.get('Content-Length') || 0) > MAX_PAGE + 1e6) return out(rpcError(null, -32600, 'That request is too big (over 20 MB).'), 413);
  let msg;
  try { const text = await request.text(); if (text.length > MAX_PAGE + 1e6) return out(rpcError(null, -32600, 'That request is too big (over 20 MB).'), 413); msg = JSON.parse(text); } catch (e) { return out(rpcError(null, -32700, 'The request was not valid JSON.'), 400); }
  const ctx = { d, env, user, origin: url.origin };
  if (msg && msg.method === 'initialize') await trace(d, request, 'mcp', 'initialize ok (' + (user.admin ? 'admin' : 'member') + ')');
  if (Array.isArray(msg)) {
    if (!msg.length) return out(rpcError(null, -32600, 'Empty batch.'), 400);
    const answers = (await Promise.all(msg.map((m) => one1(ctx, m)))).filter(Boolean);
    return answers.length ? out(answers) : out(null, 202);
  }
  const a = await one1(ctx, msg);
  return a ? out(a) : out(null, 202);
}

async function one1(ctx, m) {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
    return m && 'id' in m ? rpcError(m.id, -32600, 'Not a JSON-RPC 2.0 request.') : (m && ('result' in m || 'error' in m) ? null : rpcError(null, -32600, 'Not a JSON-RPC 2.0 request.'));
  }
  const isNote = !('id' in m) || m.id === null;
  try {
    const result = await dispatch(ctx, m.method, m.params || {});
    return isNote ? null : { jsonrpc: '2.0', id: m.id, result };
  } catch (e) {
    if (isNote) return null;
    if (e && e.rpc) return rpcError(m.id, e.rpc, e.message);
    console.error(e);
    return rpcError(m.id, -32603, 'Something went wrong on the server.');
  }
}
const rpcFail = (code, message) => Object.assign(new Error(message), { rpc: code });

async function dispatch(ctx, method, params) {
  switch (method) {
    case 'initialize': {
      const asked = String(params.protocolVersion || '');
      return {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'doorstep', title: 'DoorStep', version: VERSION },
        instructions: INSTRUCTIONS,
      };
    }
    case 'ping': return {};
    case 'tools/list': return { tools: TOOLS.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.input, annotations: t.annotations })) };
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) throw rpcFail(-32602, 'Unknown tool: ' + String(params.name).slice(0, 80));
      try {
        const result = await tool.run(ctx, params.arguments || {});
        const text = typeof result === 'string' ? result : JSON.stringify(result, null, 1);
        return { content: [{ type: 'text', text }], isError: false };
      } catch (e) {
        if (e instanceof HttpError || (e && e.toolError)) return { content: [{ type: 'text', text: e.message }], isError: true };
        console.error(e);
        return { content: [{ type: 'text', text: 'Something went wrong on the server. Please try again.' }], isError: true };
      }
    }
    case 'resources/list': return { resources: [] };
    case 'prompts/list': return { prompts: [] };
    default:
      if (method.startsWith('notifications/')) return {};
      throw rpcFail(-32601, 'Method not found: ' + method.slice(0, 80));
  }
}
const fail = (msg) => Object.assign(new Error(msg), { toolError: true });

// ── Access ─────────────────────────────────────────────────────────────
const ROLE_NAMES = { owner: 'owner', editor: 'editor', viewer: 'stats only', admin: 'admin' };
async function churchFor(ctx, churchId, needEdit) {
  churchId = String(churchId || '');
  if (!isSlug(churchId)) throw fail('No such church. Use list_churches to see church ids.');
  const c = ctx.user.admin
    ? await one(ctx.d, "SELECT id, name, 'admin' AS role FROM churches WHERE id = ?", churchId)
    : await one(ctx.d, 'SELECT c.id, c.name, m.role FROM members m JOIN churches c ON c.id = m.church_id WHERE m.email = ? AND c.id = ?', ctx.user.email, churchId);
  if (!c) throw fail('No such church. Use list_churches to see church ids.');
  if (needEdit && c.role === 'viewer') throw fail('You have stats-only access to ' + c.name + ', so pages can’t be read or changed here.');
  return c;
}
async function pageFor(ctx, church, pageId) {
  pageId = String(pageId || '');
  if (!isSlug(pageId)) throw fail('No such page. Use list_pages to see page ids.');
  const p = await one(ctx.d, 'SELECT * FROM pages WHERE church_id = ? AND id = ?', church.id, pageId);
  if (!p) throw fail('No such page in ' + church.name + '. Use list_pages to see page ids.');
  return p;
}
const by = (ctx) => (ctx.user.email + ' (via ' + String(ctx.user.app || 'Claude').slice(0, 40) + ')').slice(0, 200);
const liveUrl = (ctx, c, p) => ctx.origin + '/view/' + c + '/' + p;

// ── Big embedded files stay on the server ──────────────────────────────
// Photos and PDFs saved inside a page are data: URLs that can be megabytes long. get_page shows
// each as a short marker, and saves put the original back wherever the marker is left in place.
const BIG = 1500;
const shortHash = async (s) => (await auth.sha256(s)).slice(0, 16);
async function walkStrings(v, fn) {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) { const a = []; for (const x of v) a.push(await walkStrings(x, fn)); return a; }
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = await walkStrings(v[k], fn); return o; }
  return v;
}
const elide = (proj) => walkStrings(proj, async (s) => (s.length > BIG && /^data:/i.test(s) ? '[[embedded-file:' + (await shortHash(s)) + ']]' : s));
async function restore(proj, current) {
  const map = {};
  if (current) await walkStrings(current, async (s) => { if (s.length > BIG && /^data:/i.test(s)) map[await shortHash(s)] = s; return s; });
  let missing = 0;
  const done = await walkStrings(proj, async (s) => {
    const m = /^\[\[embedded-file:([0-9a-f]{16})\]\]$/.exec(s);
    if (!m) return s;
    if (map[m[1]]) return map[m[1]];
    missing++;
    return '';
  });
  return { project: done, missing };
}

async function readDraft(ctx, church, p) {
  const text = await ctx.env.PAGES.get('draft:' + church.id + '/' + p.id);
  if (!text) return TD.normalize(Object.assign(TD.newProject(), { title: p.name }));
  try { return TD.normalize(JSON.parse(text)); } catch (e) { throw fail('This page’s draft could not be read.'); }
}
async function writeDraft(ctx, church, p, project) {
  const text = JSON.stringify(project);
  if (text.length > MAX_PAGE) throw fail('That page is too big to save (over 20 MB).');
  const at = now();
  await ctx.env.PAGES.put('draft:' + church.id + '/' + p.id, text);
  await run(ctx.d, 'UPDATE pages SET draft_at = ?, draft_by = ? WHERE church_id = ? AND id = ?', at, by(ctx), church.id, p.id);
  return at;
}
function checkBase(p, expected) {
  if (expected && p.draft_at && expected !== p.draft_at) {
    throw fail('This page changed since you read it (saved ' + p.draft_at + ' by ' + (p.draft_by || 'someone') + '). Call get_page again and redo your change on the newest version.');
  }
}

// ── Describing the schema ──────────────────────────────────────────────
const fnText = (f) => String(f).replace(/\s+/g, ' ').slice(0, 160);
function describeFields(fields, group) {
  const list = [];
  for (const f of fields || []) {
    if (f.group) { list.push(...describeFields(f.fields, f.group)); continue; }
    const o = { key: f.k, type: f.t, label: f.l };
    if (group) o.group = group;
    if (f.rich) o.rich = true;
    if (f.opts) o.options = f.opts.map((x) => (Array.isArray(x) ? { value: x[0], label: x[1] } : { value: x, label: x }));
    if (f.min != null) o.min = f.min;
    if (f.max != null) o.max = f.max;
    if (f.unit) o.unit = f.unit;
    if (f.ph) o.example = f.ph;
    if (f.hint) o.hint = f.hint;
    if (typeof f.when === 'function') o.onlyWhen = fnText(f.when);
    if (f.item) { o.itemFields = describeFields(f.item); if (f.newItem) o.newItem = f.newItem(); }
    list.push(o);
  }
  return list;
}
function blockDefaults(type) {
  const b = TD.newBlock(type);
  delete b.id;
  return b;
}
const summaryOf = (b) => {
  try { const def = TD.BLOCKS[b.type]; return String((def.summary && def.summary(b)) || '').replace(/\s+/g, ' ').slice(0, 120); } catch (e) { return ''; }
};
const outline = (proj) => proj.blocks.map((b, i) => ({ position: i, id: b.id, type: b.type, name: TD.BLOCKS[b.type].name, summary: summaryOf(b), hiddenIn: b.hideIn && b.hideIn.length ? b.hideIn : undefined }));

// ── Changing values ────────────────────────────────────────────────────
// Objects merge into what's there (so { action: { url } } keeps the action's other fields); arrays
// and plain values replace. Keys a block doesn't have are skipped with a warning, and values are
// nudged to the right kind ("12" → 12 for a number field).
function kindOf(v) { return Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v; }
function merge(target, patch, defaults, where, warnings, strict) {
  for (const k of Object.keys(patch || {})) {
    if (k === 'id' || k === 'type' || k === '__proto__' || k === 'constructor' || k === 'prototype') { if (k !== 'id' && k !== 'type') warnings.push(where + k + ': not allowed'); continue; }
    let v = patch[k];
    const has = defaults && Object.prototype.hasOwnProperty.call(defaults, k);
    if (strict && !has) { warnings.push(where + k + ': this block has no such field (skipped). See get_block_types.'); continue; }
    const want = has ? kindOf(defaults[k]) : kindOf(target[k]);
    if (want === 'number' && typeof v === 'string' && v.trim() !== '' && isFinite(+v)) v = +v;
    if (want === 'boolean' && (v === 'true' || v === 'false')) v = v === 'true';
    if (want === 'string' && typeof v === 'number') v = String(v);
    if (want !== 'undefined' && want !== 'null' && kindOf(v) !== want && v !== null) { warnings.push(where + k + ': expected ' + want + ', got ' + kindOf(v) + ' (skipped)'); continue; }
    if (want === 'object' && v && typeof v === 'object') {
      target[k] = Object.assign({}, target[k] || {});
      merge(target[k], v, has ? defaults[k] : null, where + k + '.', warnings, false);
    } else {
      target[k] = v;
    }
  }
}
function indexOf(list, id, what) {
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) throw fail('No ' + what + ' with id "' + String(id).slice(0, 60) + '". Ids: ' + (list.map((x) => x.id).join(', ') || 'none'));
  return i;
}
function placeAt(list, item, op) {
  let at = list.length;
  if (op.before) at = indexOf(list, op.before, 'block');
  else if (op.after) at = indexOf(list, op.after, 'block') + 1;
  else if (op.position != null && isFinite(+op.position)) at = Math.max(0, Math.min(list.length, Math.floor(+op.position)));
  list.splice(at, 0, item);
  return at;
}

function applyChange(proj, op, warnings, made) {
  const where = (s) => '[' + op.op + (s ? ' ' + s : '') + '] ';
  switch (op.op) {
    case 'add_block': {
      const type = TD.RENAMED[op.type] || op.type;
      if (!TD.BLOCKS[type]) throw fail('Unknown block type "' + String(op.type).slice(0, 40) + '". Types: ' + Object.keys(TD.BLOCKS).join(', '));
      const b = TD.newBlock(type);
      merge(b, op.fields || {}, blockDefaults(type), where(type), warnings, true);
      const at = placeAt(proj.blocks, b, op);
      made.push({ op: 'add_block', id: b.id, type, position: at });
      return;
    }
    case 'update_block': {
      const b = proj.blocks[indexOf(proj.blocks, op.block, 'block')];
      merge(b, op.fields || {}, blockDefaults(b.type), where(b.id), warnings, true);
      return;
    }
    case 'remove_block': proj.blocks.splice(indexOf(proj.blocks, op.block, 'block'), 1); return;
    case 'duplicate_block': {
      const i = indexOf(proj.blocks, op.block, 'block');
      const b = Object.assign(TD.clone(proj.blocks[i]), { id: TD.uid('b') });
      proj.blocks.splice(i + 1, 0, b);
      made.push({ op: 'duplicate_block', id: b.id, position: i + 1 });
      return;
    }
    case 'move_block': {
      const [b] = proj.blocks.splice(indexOf(proj.blocks, op.block, 'block'), 1);
      if (op.before === b.id || op.after === b.id) throw fail('A block can’t move next to itself.');
      placeAt(proj.blocks, b, op);
      return;
    }
    case 'set_title': proj.title = String(op.title || '').slice(0, 120) || proj.title; return;
    case 'update_theme': {
      if (op.palette) {
        if (!TD.PALETTES[op.palette]) throw fail('Unknown palette. Palettes: ' + Object.keys(TD.PALETTES).join(', '));
        Object.assign(proj.theme, TD.PALETTES[op.palette]);
      }
      merge(proj.theme, op.fields || {}, TD.newProject().theme, where(), warnings, true);
      return;
    }
    case 'add_sheet': {
      const s = TD.newSheet();
      if (op.id && /^[a-z0-9_-]{1,40}$/i.test(op.id) && !proj.sheets.some((x) => x.id === op.id)) s.id = op.id;
      merge(s, op.fields || {}, TD.newSheet(), where('sheet'), warnings, true);
      proj.sheets.push(s);
      made.push({ op: 'add_sheet', id: s.id });
      return;
    }
    case 'update_sheet': {
      const s = proj.sheets[indexOf(proj.sheets, op.sheet, 'pop-up menu')];
      merge(s, op.fields || {}, TD.newSheet(), where(s.id), warnings, true);
      return;
    }
    case 'remove_sheet': proj.sheets.splice(indexOf(proj.sheets, op.sheet, 'pop-up menu'), 1); return;
    default: throw fail('Unknown change "' + String(op.op).slice(0, 40) + '". Use add_block, update_block, remove_block, duplicate_block, move_block, set_title, update_theme, add_sheet, update_sheet or remove_sheet.');
  }
}

// ── Tools ──────────────────────────────────────────────────────────────
const S = (props, required) => ({ type: 'object', properties: props, required: required || [], additionalProperties: false });
const CHURCH = { type: 'string', description: 'Church id, from list_churches.' };
const PAGE = { type: 'string', description: 'Page id, from list_pages.' };
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: 'list_churches', title: 'List churches',
    description: 'The churches this DoorStep account can work on, with its role in each (owner, editor, stats only, or admin for an admin connection, which reaches every church).',
    input: S({}), annotations: RO,
    async run(ctx) {
      const rows = ctx.user.admin
        ? await all(ctx.d, "SELECT id, name, 'admin' AS role FROM churches ORDER BY name")
        : await all(ctx.d, 'SELECT c.id, c.name, m.role FROM members m JOIN churches c ON c.id = m.church_id WHERE m.email = ? ORDER BY c.name', ctx.user.email);
      return { signedInAs: ctx.user.email, adminAccess: ctx.user.admin || undefined, churches: rows.map((r) => ({ id: r.id, name: r.name, role: ROLE_NAMES[r.role] || r.role, canEdit: r.role !== 'viewer' })) };
    },
  },
  {
    name: 'list_pages', title: 'List pages',
    description: 'A church’s pages: id, name, when the draft was last edited and published, whether there are unpublished changes, and the live link.',
    input: S({ church: CHURCH }, ['church']), annotations: RO,
    async run(ctx, a) {
      const c = await churchFor(ctx, a.church, false);
      const rows = await all(ctx.d, 'SELECT * FROM pages WHERE church_id = ? ORDER BY name', c.id);
      return { church: { id: c.id, name: c.name, role: ROLE_NAMES[c.role] }, pages: rows.map((p) => ({
        id: p.id, name: p.name, draftEditedAt: p.draft_at, draftEditedBy: p.draft_by, publishedAt: p.published_at, publishedBy: p.published_by,
        unpublishedChanges: !!(p.draft_at && (!p.published_at || p.draft_at > p.published_at)),
        liveUrl: p.published_at ? liveUrl(ctx, c.id, p.id) : null,
      })) };
    },
  },
  {
    name: 'get_page', title: 'Read a page',
    description: 'A page’s draft: an outline of its blocks (id, type, summary) and, unless outline_only, the whole project JSON (title, theme, blocks, sheets, times). Pass draft_edited_at from here to edit_page/save_page to avoid overwriting someone else’s newer edit.',
    input: S({ church: CHURCH, page: PAGE, outline_only: { type: 'boolean', description: 'Only the block outline, not the full JSON. Default false.' } }, ['church', 'page']),
    annotations: RO,
    async run(ctx, a) {
      const c = await churchFor(ctx, a.church, true);
      const p = await pageFor(ctx, c, a.page);
      const proj = await readDraft(ctx, c, p);
      const res = {
        church: c.id, page: p.id, name: p.name, draftEditedAt: p.draft_at, draftEditedBy: p.draft_by, publishedAt: p.published_at,
        unpublishedChanges: !!(p.draft_at && (!p.published_at || p.draft_at > p.published_at)),
        liveUrl: p.published_at ? liveUrl(ctx, c.id, p.id) : null,
        title: proj.title,
        outline: outline(proj),
        sheets: proj.sheets.map((s) => ({ id: s.id, title: s.title, items: s.items.length })),
        times: proj.times.map((t) => ({ id: t.id, name: t.name, when: TD.describeTime(t) })),
      };
      if (!a.outline_only) res.project = await elide(proj);
      return res;
    },
  },
  {
    name: 'get_block_types', title: 'Block types and fields',
    description: 'What a page can hold. With no type: every block type (key, name, what it’s for), the action types, theme fields and palettes. With a type: that block’s fields (key, kind, options, limits, hints, when a field applies) and its default values.',
    input: S({ type: { type: 'string', description: 'A block type key, e.g. hero, buttons, text, feed, spotlight.' } }),
    annotations: RO,
    async run(ctx, a) {
      if (a.type) {
        const type = TD.RENAMED[a.type] || a.type;
        const def = TD.BLOCKS[type];
        if (!def) throw fail('Unknown block type. Types: ' + Object.keys(TD.BLOCKS).join(', '));
        return { type, name: def.name, description: def.desc, fields: describeFields(def.fields), commonFields: describeFields(TD.COMMON_FIELDS).concat([{ key: 'hideIn', type: 'array', label: 'Time tabs where this block is hidden (\'normal\' or a time id)' }]), defaults: blockDefaults(type), action: TD.newAction('link') };
      }
      return {
        blockTypes: Object.keys(TD.BLOCKS).map((k) => ({ type: k, name: TD.BLOCKS[k].name, description: TD.BLOCKS[k].desc })),
        actionTypes: TD.ACTIONS.map(([type, label]) => ({ type, label })),
        actionFields: TD.newAction('none'),
        themeFields: describeFields(TD.THEME_FIELDS),
        palettes: Object.keys(TD.PALETTES),
        sheetFields: describeFields(TD.SHEET_FIELDS),
        timeFields: describeFields(TD.TIME_FIELDS),
        richText: '**bold**, *italic*, ==accent==, [text](https://…), [[#hex|colored words]], blank line = new paragraph',
      };
    },
  },
  {
    name: 'edit_page', title: 'Edit a page’s draft',
    description: 'Make changes to a page’s draft, in order, and save it. Changes: ' +
      '{op:"add_block", type, fields?, before?|after? (block id) | position?}, ' +
      '{op:"update_block", block (id), fields} (objects like action/style merge; arrays like items replace whole), ' +
      '{op:"remove_block", block}, {op:"duplicate_block", block}, {op:"move_block", block, before?|after?|position?}, ' +
      '{op:"set_title", title}, {op:"update_theme", palette?, fields?}, ' +
      '{op:"add_sheet", id?, fields}, {op:"update_sheet", sheet (id), fields}, {op:"remove_sheet", sheet}. ' +
      'Visitors don’t see it until publish_page.',
    input: S({
      church: CHURCH, page: PAGE,
      changes: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', properties: { op: { type: 'string', enum: ['add_block', 'update_block', 'remove_block', 'duplicate_block', 'move_block', 'set_title', 'update_theme', 'add_sheet', 'update_sheet', 'remove_sheet'] } }, required: ['op'], additionalProperties: true } },
      draft_edited_at: { type: 'string', description: 'draftEditedAt from get_page. If the page changed since, nothing is saved.' },
    }, ['church', 'page', 'changes']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(ctx, a) {
      const c = await churchFor(ctx, a.church, true);
      const p = await pageFor(ctx, c, a.page);
      checkBase(p, a.draft_edited_at);
      if (!Array.isArray(a.changes) || !a.changes.length) throw fail('Give at least one change.');
      if (a.changes.length > 100) throw fail('At most 100 changes at once.');
      const current = await readDraft(ctx, c, p);
      const proj = TD.clone(current);
      const warnings = [], made = [];
      for (const op of a.changes) applyChange(proj, op || {}, warnings, made);
      const r = await restore(proj, current);
      if (r.missing) warnings.push(r.missing + ' embedded file marker(s) didn’t match a file on this page and were cleared.');
      const saved = TD.normalize(r.project);
      const at = await writeDraft(ctx, c, p, saved);
      return { saved: true, draftEditedAt: at, published: false, note: 'Saved as a draft. Call publish_page to make it live.', created: made.length ? made : undefined, warnings: warnings.length ? warnings : undefined, outline: outline(saved) };
    },
  },
  {
    name: 'save_page', title: 'Replace a page’s draft',
    description: 'Replace a page’s whole draft with a project JSON (as from get_page’s project). Use for big rewrites; prefer edit_page for small changes. Requires draft_edited_at from get_page when the page already has a draft. Unknown block types are dropped; missing fields get defaults.',
    input: S({
      church: CHURCH, page: PAGE,
      project: { type: 'object', description: 'The whole project: { title, theme, blocks[], sheets[], times[], exp }.' },
      draft_edited_at: { type: 'string', description: 'draftEditedAt from get_page.' },
    }, ['church', 'page', 'project']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(ctx, a) {
      const c = await churchFor(ctx, a.church, true);
      const p = await pageFor(ctx, c, a.page);
      if (p.draft_at && !a.draft_edited_at) throw fail('Pass draft_edited_at from get_page, so a newer edit isn’t overwritten.');
      checkBase(p, a.draft_edited_at);
      const proj = a.project;
      if (!proj || typeof proj !== 'object' || !Array.isArray(proj.blocks)) throw fail('project needs a blocks array.');
      const current = await readDraft(ctx, c, p);
      const r = await restore(proj, current);
      const warnings = [];
      if (r.missing) warnings.push(r.missing + ' embedded file marker(s) didn’t match a file on this page and were cleared.');
      const dropped = proj.blocks.filter((b) => !b || !(TD.BLOCKS[b.type] || TD.RENAMED[b.type])).length;
      if (dropped) warnings.push(dropped + ' block(s) with an unknown type were dropped.');
      const ids = new Set();
      for (const b of r.project.blocks) { if (b && (!b.id || ids.has(b.id))) b.id = TD.uid('b'); if (b) ids.add(b.id); }
      const saved = TD.normalize(r.project);
      const at = await writeDraft(ctx, c, p, saved);
      return { saved: true, draftEditedAt: at, published: false, note: 'Saved as a draft. Call publish_page to make it live.', warnings: warnings.length ? warnings : undefined, outline: outline(saved) };
    },
  },
  {
    name: 'list_templates', title: 'List page templates',
    description: 'The starting points available for new pages (for create_page).',
    input: S({}), annotations: RO,
    async run(ctx) { return { templates: await templateList(ctx) }; },
  },
  {
    name: 'create_page', title: 'Make a new page',
    description: 'Make a new page in a church, blank or from a template (see list_templates). Returns its id. It isn’t live until published, and the church still pastes its install code into their website once (from the page’s ⚙ Settings in the portal).',
    input: S({ church: CHURCH, name: { type: 'string', description: 'Page name, e.g. "Easter tap tag".' }, template: { type: 'string', description: 'Template id from list_templates. Leave out for a blank page.' } }, ['church', 'name']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(ctx, a) {
      const c = await churchFor(ctx, a.church, true);
      const name = String(a.name || '').trim().slice(0, 80);
      if (!name) throw fail('Give the page a name.');
      let proj = null;
      if (a.template) {
        const t = (await templateList(ctx)).find((x) => x.id === a.template);
        if (!t) throw fail('No such template. Use list_templates.');
        proj = t.server ? JSON.parse(await templates.projectFor(ctx.d, ctx.env, t.id)) : TD.TEMPLATES[t.id].build();
      }
      const root = slugify(name) || 'page';
      let id = '';
      for (let i = 1; i < 200 && !id; i++) {
        const tryId = i === 1 ? root : root.slice(0, 46) + '-' + i;
        if (!(await one(ctx.d, 'SELECT 1 FROM pages WHERE church_id = ? AND id = ?', c.id, tryId))) id = tryId;
      }
      if (!id) throw fail('Pick a different name.');
      await run(ctx.d, 'INSERT INTO pages (church_id, id, name, created_at) VALUES (?, ?, ?, ?)', c.id, id, name, now());
      await auth.log(ctx.d, ctx.user.email, 'page.add', id, name + ' (via ' + ctx.user.app + ')', c.id);
      const p = await pageFor(ctx, c, id);
      const project = TD.normalize(Object.assign(proj || TD.newProject(), { title: name }));
      const at = await writeDraft(ctx, c, p, project);
      return { created: true, church: c.id, page: id, name, draftEditedAt: at, outline: outline(project), editInPortal: ctx.origin + '/app/editor?church=' + encodeURIComponent(c.id) + '&page=' + encodeURIComponent(id) };
    },
  },
  {
    name: 'publish_page', title: 'Publish a page',
    description: 'Make a page’s current draft live for visitors (on the church’s website through its install code, and at the page’s /view/ link). Only do this when the person wants the change live.',
    input: S({ church: CHURCH, page: PAGE, draft_edited_at: { type: 'string', description: 'Optional: draftEditedAt you last saw. If the draft changed since, nothing is published.' } }, ['church', 'page']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(ctx, a) {
      const c = await churchFor(ctx, a.church, true);
      const p = await pageFor(ctx, c, a.page);
      checkBase(p, a.draft_edited_at);
      if (!p.draft_at) throw fail('This page has nothing to publish yet.');
      const proj = await readDraft(ctx, c, p);
      if (!proj.blocks.length) throw fail('This page has no blocks yet, so there’s nothing to publish.');
      const formUrl = ctx.origin + '/api/form/' + encodeURIComponent(c.id) + '/' + encodeURIComponent(p.id);
      const html = render(Object.assign({}, proj, { exp: Object.assign({}, proj.exp, { fullDoc: false }) }), { formUrl });
      const at = now();
      const title = String(proj.title || p.name).slice(0, 120);
      await ctx.env.PAGES.put('live:' + c.id + '/' + p.id, html, { metadata: { at, title: encodeURIComponent(title) } });
      await run(ctx.d, 'UPDATE pages SET published_at = ?, published_by = ? WHERE church_id = ? AND id = ?', at, by(ctx), c.id, p.id);
      await auth.log(ctx.d, ctx.user.email, 'page.publish', p.id, p.name + ' (via ' + ctx.user.app + ')', c.id);
      return {
        published: true, publishedAt: at, liveUrl: liveUrl(ctx, c.id, p.id),
        note: p.published_at ? 'Live now. The church’s website shows it within about a minute.' : 'First publish. The page is live at liveUrl; to show it on the church’s website, paste the page’s install code (portal → the page’s ⚙ Settings) into the site once.',
      };
    },
  },
  {
    name: 'get_stats', title: 'Tap stats',
    description: 'Tap stats for a church: per page, visits and button taps over the last N days, with the most-tapped buttons. With page, also visits and taps per day. No personal data is kept about visitors.',
    input: S({ church: CHURCH, days: { type: 'integer', minimum: 1, maximum: 365, description: 'How many days back, today included. Default 30.' }, page: { type: 'string', description: 'Optional page id for a day-by-day breakdown.' } }, ['church']),
    annotations: RO,
    async run(ctx, a) {
      const c = await churchFor(ctx, a.church, false);
      const days = Math.min(Math.max(parseInt(a.days, 10) || 30, 1), 365);
      const s = await stats.churchStats(ctx.d, c.id, days);
      const from = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
      const pages = await all(ctx.d, 'SELECT id, name FROM pages WHERE church_id = ? ORDER BY name', c.id);
      const names = Object.fromEntries(pages.map((p) => [p.id, p.name]));
      const res = { church: c.name, from, to: new Date().toISOString().slice(0, 10), days, pages: [] };
      for (const id of new Set(pages.map((p) => p.id).concat(Object.keys(s.pages)))) {
        const ps = s.pages[id] || { views: {}, taps: {} };
        let visits = 0, taps = 0;
        const buttons = {};
        for (const day in ps.views) if (day >= from) visits += ps.views[day];
        for (const day in ps.taps) if (day >= from) for (const l in ps.taps[day]) { taps += ps.taps[day][l]; buttons[l] = (buttons[l] || 0) + ps.taps[day][l]; }
        const row = { page: id, name: names[id] || id + ' (deleted)', visits, taps, topButtons: Object.entries(buttons).sort((x, y) => y[1] - x[1]).slice(0, 10).map(([label, n]) => ({ label, taps: n })) };
        if (a.page === id) {
          row.byDay = [];
          for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.now(); t += 864e5) {
            const day = new Date(t).toISOString().slice(0, 10);
            row.byDay.push({ day, visits: ps.views[day] || 0, taps: Object.values(ps.taps[day] || {}).reduce((x, y) => x + y, 0) });
          }
        }
        res.pages.push(row);
      }
      res.pages.sort((x, y) => y.visits - x.visits);
      res.totals = { visits: res.pages.reduce((x, p) => x + p.visits, 0), taps: res.pages.reduce((x, p) => x + p.taps, 0) };
      return res;
    },
  },
];

async function templateList(ctx) {
  const rows = await all(ctx.d, 'SELECT id, name, descr FROM templates WHERE hidden = 0 ORDER BY position, name');
  if (rows.length) return rows.map((t) => ({ id: t.id, name: t.name, description: t.descr, server: true }));
  return Object.keys(TD.TEMPLATES).filter((k) => !['blank', 'bethany', 'tour'].includes(k)).map((k) => ({ id: k, name: TD.TEMPLATES[k].name, description: TD.TEMPLATES[k].desc, server: false }));
}

export const TOOL_NAMES = TOOLS.map((t) => t.name);
