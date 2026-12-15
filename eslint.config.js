// Aegis KISS — Mechanical ESLint Config (type-aware structural checks for product code)
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const srcDirs = (process.env.AEGIS_SRC_DIRS || 'src,app,lib')
  .split(',')
  .map((s) => s.trim().replace(/^\.\//u, '').replace(/\/+$/u, ''))
  .filter(Boolean);
// Padrões de arquivo SEM alternância `{a,b}` de propósito: o minimatch 3.x
// chama `brace-expansion` como função, e repositórios que fixam
// `brace-expansion` >= 2 (ex.: override de segurança) quebram o carregamento
// da config com `TypeError: expand is not a function` — antes de qualquer
// análise do diff. Sem `{...}` nos padrões, o minimatch retorna o padrão
// intacto sem chamar `expand`, e o gate continua idêntico (a expansão manual
// abaixo casa exatamente os mesmos arquivos que a alternância casaria).
const TS_EXTS = ['ts', 'tsx', 'mts', 'cts'];
const JS_TS_EXTS = [...TS_EXTS, 'js', 'jsx', 'mjs', 'cjs'];
const TEST_KINDS = ['test', 'spec'];
const tsProductFiles = srcDirs.flatMap((dir) => TS_EXTS.map((ext) => `${dir}/**/*.${ext}`));
const jsAndTsProductFiles = srcDirs.flatMap((dir) => JS_TS_EXTS.map((ext) => `${dir}/**/*.${ext}`));
const testFileIgnores = TEST_KINDS.flatMap((kind) => JS_TS_EXTS.map((ext) => `**/*.${kind}.${ext}`));

const rawTsConfigEnv = process.env.AEGIS_TSCONFIG_PATH;
const tsProjectPath = rawTsConfigEnv === 'NONE'
  ? null
  : (rawTsConfigEnv
    ? rawTsConfigEnv
    : (existsSync(resolve(process.cwd(), 'tsconfig.json'))
      ? './tsconfig.json'
      : (existsSync(resolve(process.cwd(), 'tsconfig.app.json')) ? './tsconfig.app.json' : null)));

const sharedRestrictedProperties = [
  {
    object: 'Math',
    property: 'random',
    message: 'Math.random() is predictable; use node:crypto or an explicit seed.',
  },
  {
    object: 'performance',
    property: 'now',
    message: 'Implicit monotonic clock (performance.now()) violates DETERMINISTIC-TIME; pass an explicit timestamp parameter.',
  },
];

const sharedRestrictedSyntax = [
  {
    selector: 'UnaryExpression[operator="delete"]',
    message: 'Avoid delete operator on objects; use destructuring, undefined assignment, or Map.',
  },
  {
    selector: 'CallExpression[callee.object.name="Date"][callee.property.name="now"]',
    message: 'Implicit system clock (Date.now()) violates DETERMINISTIC-TIME; pass an explicit timestamp parameter.',
  },
  {
    selector: 'NewExpression[callee.name="Date"][arguments.length=0]',
    message: 'Implicit system clock (new Date()) violates DETERMINISTIC-TIME; pass an explicit timestamp parameter.',
  },
  {
    selector: 'CallExpression[callee.name="Date"]',
    message: 'Implicit system clock (Date()) violates DETERMINISTIC-TIME; pass an explicit timestamp parameter.',
  },
  {
    selector: "CallExpression[callee.property.name='forEach'] > :matches(ArrowFunctionExpression, FunctionExpression)[async=true]",
    message: 'Async callback in forEach is not awaited; use for...of with await or Promise.all(map(...)).',
  },
  {
    selector: "CallExpression[callee.property.name='then'][arguments.length=2]",
    message: 'Mixed then(onFulfilled, onRejected) hides rejection handling; use .then(...).catch(...).',
  },
  {
    selector: "MemberExpression[computed=true][property.type='Literal'][property.value=/^#/]",
    message: 'Bracket access to a #-private name bypasses encapsulation checks; use the declared private field/method directly.',
  },
  {
    selector: "CallExpression[callee.property.name='catch'] > :matches(ArrowFunctionExpression, FunctionExpression) > BlockStatement[body.length=0]",
    message: 'Empty .catch() callback swallows rejections silently; handle, log, or rethrow the error.',
  },
];

const coreSafetyRules = {
  'no-debugger': 'error',
  'no-eval': 'error',
  'no-new-func': 'error',
  'no-implied-eval': 'error',
  'no-duplicate-imports': 'error',
  eqeqeq: 'error',
  'no-throw-literal': 'error',
  'use-isnan': 'error',
  'no-async-promise-executor': 'error',
  'no-useless-catch': 'error',
};

const doubleAssertionRule = {
  selector: 'TSAsExpression > TSAsExpression',
  message: 'Double type assertion (as ... as ...) bypasses TypeScript safety; use an explicit type guard.',
};

const delegatedProjectIgnores = [];
if (process.env.AEGIS_ESLINT_INCLUDE_DELEGATED !== '1') {
  try {
    const cfgPath = resolve(process.cwd(), '.harness/config/project.json');
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (typeof cfg?.projectRoot === 'string' && cfg.projectRoot.trim() && cfg.lintCommand !== undefined) {
        const clean = cfg.projectRoot.trim().replace(/^\.\//u, '').replace(/\/+$/u, '');
        if (clean && clean !== '.') delegatedProjectIgnores.push(`${clean}/**`);
      }
    }
  } catch {
    // Ignora config inválida aqui; product_checker validará explicitamente.
  }
}

const runtimeGlobals = Object.fromEntries([
  'window', 'document', 'self', 'navigator', 'location', 'localStorage', 'sessionStorage',
  'indexedDB', 'caches', 'fetch', 'Request', 'Response', 'Headers', 'URL', 'URLSearchParams',
  'AbortController', 'AbortSignal', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'queueMicrotask', 'structuredClone', 'crypto', 'TextEncoder', 'TextDecoder', 'console',
  'importScripts', 'clients', 'registration', 'process', 'Buffer', 'globalThis',
  'DOMException', 'CustomEvent', 'Event', 'MessageEvent', 'Worker',
].map((name) => [name, 'readonly']));

export default [
  {
    ignores: [
      'node_modules/**',
      '.next/**',
      '_next/**',
      'dist/**',
      'coverage/**',
      'build/**',
      'scratch/**',
      '.harness/runtime/**',
      ...testFileIgnores,
      ...delegatedProjectIgnores,
    ],
  },

  js.configs.recommended,

  {
    files: jsAndTsProductFiles,

    languageOptions: {
      globals: runtimeGlobals,
    },

    rules: {
      ...coreSafetyRules,
      'no-console': ['error', { allow: ['warn', 'error'] }],
      'no-array-constructor': 'error',
      'no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'max-depth': ['warn', 4],
      'complexity': ['warn', { max: 12 }],
      'max-lines-per-function': ['warn', { max: 80, skipBlankLines: true, skipComments: true }],
      'max-params': ['warn', { max: 4 }],
      'no-nested-ternary': 'warn',
      'max-classes-per-file': ['warn', 1],
      'no-restricted-properties': ['error', ...sharedRestrictedProperties],
      'no-restricted-syntax': ['error', ...sharedRestrictedSyntax],
    },
  },

  {
    // Hooks/benchmarks do harness: só segurança/correção (complexidade e relógio de benchmark são legítimos aqui).
    files: ['.agents/**/*.mjs', 'benchmarks/**/*.mjs'],
    languageOptions: { globals: runtimeGlobals },
    rules: {
      ...coreSafetyRules,
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
    },
  },

  {
    files: tsProductFiles,

    languageOptions: {
      parser: tseslint.parser,
      ...(tsProjectPath
        ? {
          parserOptions: {
            project: tsProjectPath,
            tsconfigRootDir: dirname(resolve(process.cwd(), tsProjectPath)),
          },
        }
        : {}),
    },

    plugins: {
      '@typescript-eslint': tseslint.plugin,
    },

    rules: {
      // TypeScript compiler verifica identificadores não declarados (incluindo DOM/WebWorker/ambient globals)
      'no-undef': 'off',

      // Observability & async safety
      'no-array-constructor': 'off',
      '@typescript-eslint/no-array-constructor': 'error',
      ...(tsProjectPath
        ? {
          '@typescript-eslint/no-floating-promises': 'error',
          '@typescript-eslint/no-misused-promises': 'error',
          '@typescript-eslint/only-throw-error': 'error',
          '@typescript-eslint/consistent-type-imports': 'warn',
          '@typescript-eslint/no-unsafe-type-assertion': 'warn',
        }
        : {}),

      // Type discipline
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          minimumDescriptionLength: 8,
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
        },
      ],
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],

      // Preserva regras compartilhadas + duplo cast em arquivos TS
      'no-restricted-syntax': ['error', ...sharedRestrictedSyntax, doubleAssertionRule],
    },
  },
];
