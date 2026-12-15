// Connecting Claude to a DoorStep account: /oauth/register, /oauth/authorize, /oauth/token,
// /oauth/revoke (see server/oauth.js).
import { db } from '../../server/db.js';
import { route } from '../../server/oauth.js';

export const onRequest = async (ctx) => route(await db(ctx.env), ctx.env, ctx.request);
