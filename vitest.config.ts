import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/e2e/**', 'node_modules/**'],
    // Git-backed conflict / snapshot tests contend on small VMs when every file forks.
    testTimeout: 20_000,
    maxWorkers: 2,
  },
})
