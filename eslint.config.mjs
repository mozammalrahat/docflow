import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/coverage/**', '**/node_modules/**', '**/*.config.*'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': 'error',
    },
  },
  {
    // Boundary rule: the UI talks to the API contract only — never to the DB, queue or worker internals.
    files: ['apps/web/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            '@app/db',
            '@app/queue',
            '@app/extraction',
            '@app/db/*',
            '@app/queue/*',
            '@app/extraction/*',
          ],
        },
      ],
      'no-console': 'off',
    },
  },
);
