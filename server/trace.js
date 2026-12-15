// Temporary step-by-step trace of connecting Claude (sign-in → Allow → token), to find where the
// sign-in loops in some browsers. Keeps no emails, passwords, codes or tokens: only which step ran,
// what happened, the browser's Sec-Fetch-Site, which DoorStep cookies came along, and the browser name.
// Rows older than a day are dropped and at most 500 are kept. Read with GET /api/trace?key=… (the key's
// hash is below). Remove this file and its calls once connecting works everywhere.
import { all, run } from './db.js';

const KEY_HASH = '279fe3891862a1b9cb79ad43b1b9c5f32b09625b63749604b0c2d47df936854c';
const ensure = (d) => d.prepare('CREATE TABLE IF NOT EXISTS oauth_trace (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, step TEXT NOT NULL, detail TEXT NOT NULL DEFAULT \'\', site TEXT NOT NULL DEFAULT \'\', cookies TEXT NOT NULL DEFAULT \'\', ua TEXT NOT NULL DEFAULT \'\')').run();

function browser(ua) {
  ua = String(ua || '');
  const m = /(Electron|Claude)\/[\d.]+|Edg\/[\d.]+|Chrome\/[\d.]+|Version\/[\d.]+ .*Safari|Firefox\/[\d.]+/.exec(ua);
  return ((m && m[0]) || ua.slice(0, 40)) + (/Mobile/.test(ua) ? ' mobile' : '') + (/Macintosh/.test(ua) ? ' mac' : /Windows/.test(ua) ? ' win' : /iPhone|iPad/.test(ua) ? ' ios' : /Android/.test(ua) ? ' android' : '');
}
export async function trace(d, request, step, detail) {
  try {
    await ensure(d);
    const c = request ? request.headers.get('Cookie') || '' : '';
    const cookies = ['td_session', 'td_admin', 'td_gstate'].filter((n) => new RegExp('(^|;\\s*)' + n + '=').test(c)).join(',') || '-';
    await run(d, 'INSERT INTO oauth_trace (at, step, detail, site, cookies, ua) VALUES (?, ?, ?, ?, ?, ?)', new Date().toISOString(), String(step).slice(0, 40), String(detail || '').slice(0, 300),
      request ? request.headers.get('Sec-Fetch-Site') || '-' : '', cookies, request ? browser(request.headers.get('User-Agent')) : '');
    if (Math.random() < 0.1) await run(d, 'DELETE FROM oauth_trace WHERE at < ? OR id <= (SELECT MAX(id) - 500 FROM oauth_trace)', new Date(Date.now() - 864e5).toISOString());
  } catch (e) { console.error(e); } // tracing must never break sign-in
}
export async function read(d, key) {
  const enc = new TextEncoder().encode('trace:' + String(key || ''));
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc))].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (h !== KEY_HASH) return null;
  await ensure(d);
  const rows = await all(d, 'SELECT * FROM oauth_trace ORDER BY id DESC LIMIT 150');
  return rows.reverse().map((r) => [r.at.slice(11, 23), r.step, r.detail, 'site=' + r.site, 'cookies=' + r.cookies, r.ua].join(' | ')).join('\n') + '\n';
}
