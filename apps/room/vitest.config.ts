import { defineConfig } from 'vitest/config'

// The runtime test bundles the Worker and boots it in workerd, which takes
// longer than Vitest's five-second default.
export default defineConfig({
  test: {
    hookTimeout: 60_000,
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
  },
})
