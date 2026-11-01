import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'coverage/'] },
  js.configs.recommended,
  {
    rules: {
      'no-unused-vars': ['error', { args: 'after-used', caughtErrors: 'none' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-control-regex': 'off', // log cleaning strips ANSI escapes on purpose
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'prefer-const': 'error',
      'no-var': 'error',
      'no-shadow': 'error',
      'no-use-before-define': ['error', { functions: false, classes: true, variables: false }],
      'no-throw-literal': 'error',
      'no-return-await': 'error',
      'require-await': 'error',
      'no-await-in-loop': 'off',
      'no-template-curly-in-string': 'error',
      'no-unreachable-loop': 'error',
      'no-promise-executor-return': 'off',
    },
  },
  { files: ['public/**'], languageOptions: { globals: globals.browser } },
  { files: ['server/**', 'test/**', 'scripts/**', '*.js'], languageOptions: { globals: globals.node } },
  // Browser tests run some of their code inside the page.
  { files: ['test/e2e/**'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
];
