// Package tiers: each package may import only the packages in its list. Tests are left out of the
// graph (see `exclude`), so a package's tests may use `testing`.
const allowed = {
  harness: [],
  'model-pi': ['harness'],
  'model-compat': ['harness'],
  'question-tools': ['harness'],
  testing: ['harness'],
  lineage: ['harness', 'question-tools'],
  acp: ['harness', 'question-tools'],
}
const alt = (names) => names.map((n) => n.replace(/[-]/g, '\\-')).join('|')
const scope = 'node_modules/@workers-intelligence-commons/'
const nodeEntry = '(^|/)node\\.ts$'

module.exports = {
  forbidden: [
    // A workspace import resolves either to the package folder or, through the isolated linker,
    // to its link under node_modules; both forms are checked.
    ...Object.entries(allowed).map(([name, deps]) => ({
      name: `graph-${name}`,
      severity: 'error',
      from: { path: `^packages/${name}/` },
      to: {
        path: `^packages/[^/]+/|${scope}`,
        pathNot: [`^packages/(${alt([name, ...deps])})/`, `${scope}(${alt([name, ...deps])})/`],
      },
    })),
    {
      name: 'node-only-in-node-ts',
      comment: 'Code outside a node.ts entry point runs on Cloudflare Workers and in browsers.',
      severity: 'error',
      from: { path: '^packages/', pathNot: nodeEntry },
      to: { dependencyTypes: ['core'] },
    },
    {
      name: 'node-ts-not-imported-by-web-code',
      comment: 'Importing a node.ts file would bring Node into a web-standard entry point.',
      severity: 'error',
      from: { path: '^packages/', pathNot: nodeEntry },
      to: { path: nodeEntry },
    },
    {
      name: 'effect-root-only',
      comment:
        'Effect marks some of its sub-modules unstable, and those can break in a minor release; the SDK imports only the root module.',
      severity: 'error',
      from: { path: '^packages/[^/]+/src/' },
      to: { path: '/effect/dist/', pathNot: '/effect/dist/index[.]js$' },
    },
    {
      name: 'no-cycle',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'import-resolved',
      comment: 'An unresolved import would escape every rule above.',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    // The workspace packages export their .ts sources; without these options their imports stay
    // unresolved and the graph rules see nothing.
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'default'],
      extensions: ['.ts', '.js', '.mjs', '.cjs'],
    },
    exclude: { path: '(^|/)test/' },
  },
}
