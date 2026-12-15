// The editor's own block schema and renderer (editor/schema.js, editor/render.js), loaded on the
// server so pages edited through the MCP connector (mcp.js) are checked and published exactly as
// the editor would do it.
import './td-window.js';
import '../editor/schema.js';
import '../editor/render.js';

const TD = globalThis.TD;

// Cloudflare's bundler adds __name(fn, "name") calls (sometimes renamed __name2 etc.) inside
// functions to keep their names. The page's runtime is a function the renderer turns into text
// (tdRuntime.toString()), so those calls end up in the published page, where they don't exist.
// Give the page a stand-in for each one used.
export function render(project, opts) {
  const html = TD.render(project, opts);
  const names = [...new Set((html.match(/\b__name\d*(?=\()/g) || []))];
  if (!names.length) return html;
  const shim = names.map((n) => 'var ' + n + '=function(f){return f};').join('');
  return html.replace('<script>\n(', '<script>\n' + shim + '\n(');
}
export default TD;
