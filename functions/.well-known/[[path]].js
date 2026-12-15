// OAuth discovery for the MCP connector: /.well-known/oauth-protected-resource and
// /.well-known/oauth-authorization-server (see server/oauth.js).
import { wellKnown } from '../../server/oauth.js';

export const onRequest = (ctx) => wellKnown(ctx.request);
