// The app is plain <script> files sharing one global scope (no modules, no build).
// For each file, the top-level names declared by the OTHER files are injected as
// globals, so the linter can catch what would otherwise only fail in a browser:
//   no-undef      a typo, or a name no file defines
//   no-redeclare  the same top-level name declared in two files (a load-time
//                 SyntaxError for let/const)
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = join(import.meta.dirname, 'js');
const files = readdirSync(dir).filter(f => f.endsWith('.js'));

const decls = {};                       // file -> { name: 'readonly' | 'writable' }
for (const f of files) {
  const src = readFileSync(join(dir, f), 'utf8');
  const d = decls[f] = {};
  for (const m of src.matchAll(/^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/gm)) d[m[1]] = 'readonly';
  for (const m of src.matchAll(/^const\s+([A-Za-z_$][\w$]*)/gm)) d[m[1]] = 'readonly';
  for (const m of src.matchAll(/^(?:let|var)\s+([A-Za-z_$][\w$]*)/gm)) d[m[1]] = 'writable';
}

const browser = Object.fromEntries([
  'window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage',
  'console', 'performance', 'crypto', 'matchMedia', 'getComputedStyle',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask',
  'URL', 'URLSearchParams', 'MessageChannel', 'ResizeObserver', 'MediaStream',
  'Event', 'CustomEvent', 'HTMLElement', 'Node', 'Peer',
].map(n => [n, 'readonly']));

export default [
  { ignores: ['js/vendor/**'] },
  ...files.map(f => ({
    files: [`js/${f}`],
    languageOptions: {
      ecmaVersion: 2022, sourceType: 'script',
      globals: { ...browser, ...Object.assign({}, ...files.filter(o => o !== f).map(o => decls[o])) },
    },
    rules: {
      'no-undef': 'error',
      'no-redeclare': ['error', { builtinGlobals: true }],
      'no-global-assign': 'error',
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-unreachable': 'error',
      'no-const-assign': 'error',
      'no-unused-vars': ['warn', { vars: 'local', args: 'none', caughtErrors: 'none' }],
    },
  })),
];
