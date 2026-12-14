// Stub for react-devtools-core — ink@7 imports this optionally but esbuild
// emits the import verbatim when it is in the "external" list. Since Node
// resolves static ESM imports eagerly at startup, the missing package crashes
// the CLI before any user code runs. This stub satisfies the import with a
// no-op so the optional devtools path inside ink is silently disabled.
export default { connectToDevTools: () => {}, initialize: () => {} };
