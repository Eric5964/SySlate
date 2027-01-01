import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';

// High-signal static checks only. This codebase is plain JavaScript (no
// TypeScript), with many intentional empty catches and legacy patterns, so
// the rules here target real runtime hazards (undeclared identifiers, hook
// ordering, unreachable/duplicate code) rather than formatting.
const reactNativeGlobals = {
    __DEV__: 'readonly',
    ErrorUtils: 'readonly',
    HermesInternal: 'readonly',
    global: 'readonly',
    navigator: 'readonly',
    performance: 'readonly',
    requestAnimationFrame: 'readonly',
    cancelAnimationFrame: 'readonly',
    requestIdleCallback: 'readonly',
    cancelIdleCallback: 'readonly',
};

export default [
    {
        linterOptions: {
            // The source carries many deliberate react-hooks/exhaustive-deps
            // suppressions; that rule is intentionally not enabled here.
            reportUnusedDisableDirectives: 'off',
        },
        ignores: [
            'node_modules/**',
            'ios/**',
            'android/**',
            'dist/**',
            '.vs/**',
            'coverage/**',
        ],
    },
    js.configs.recommended,
    {
        files: ['**/*.{js,jsx,mjs,cjs}'],
        languageOptions: {
            ecmaVersion: 'latest',
            sourceType: 'module',
            parserOptions: {
                ecmaFeatures: { jsx: true },
            },
            globals: {
                ...globals.browser,
                ...globals.es2021,
                ...globals.node,
                ...reactNativeGlobals,
            },
        },
        plugins: {
            'react-hooks': reactHooks,
        },
        rules: {
            // Empty catches are deliberate throughout this app (logging and
            // native-bridge probes must never throw). Real bugs show up via
            // the explicit crash logging paths instead.
            'no-empty': ['error', { allowEmptyCatch: true }],
            'no-unused-vars': ['error', {
                args: 'none',
                caughtErrors: 'none',
                ignoreRestSiblings: true,
                // React is imported for JSX even where the transform doesn't
                // reference the binding directly.
                varsIgnorePattern: '^(?:React$|_)',
            }],
            'react-hooks/rules-of-hooks': 'error',
            'no-constant-binary-expression': 'error',
            'no-self-compare': 'error',
        },
    },
    {
        files: ['tests/**/*.{js,mjs,cjs}'],
        languageOptions: {
            globals: {
                ...globals.node,
            },
        },
    },
];
