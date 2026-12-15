// DoorStep's MCP connector for Claude (see server/mcp.js; sign-in in server/oauth.js).
import { db, HttpError } from '../server/db.js';
import { handle } from '../server/mcp.js';

export async function onRequest(ctx) {
  try {
    return await handle(await db(ctx.env), ctx.env, ctx.request);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: e instanceof HttpError ? e.message : 'Something went wrong on the server.' } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
}
