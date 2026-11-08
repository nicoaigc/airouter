import tseslint from 'typescript-eslint';

export default [
  {
    ignores: [
      '**/node_modules/**', '**/dist/**', '**/coverage/**',
      'docs/**', '.workbuddy/**', 'scripts/**',
      '**/*.vue', '**/*.md', '**/*.json',
    ],
  },
  ...tseslint.configs.recommended.map((c) => ({ ...c, files: ['**/*.ts'] })),
  {
    files: ['**/*.ts'],
    rules: {
      'no-undef': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
];
