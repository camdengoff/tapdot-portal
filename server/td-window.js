// The editor's schema.js and render.js attach everything to window.TD. Workers have no window,
// so point it at the global object before they load (imported first by td.js).
if (typeof globalThis.window === 'undefined') globalThis.window = globalThis;
