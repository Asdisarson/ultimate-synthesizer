import { defineConfig } from 'vitest/config'

const integration = process.env.SC_INTEGRATION === '1'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'sc-core',
          environment: 'node',
          include: ['packages/sc-core/src/**/*.test.ts'],
          exclude: ['**/*.integration.test.ts'],
        },
      },
      {
        test: {
          name: 'mcp',
          environment: 'node',
          include: ['packages/mcp/src/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'app',
          environment: 'node',
          include: ['packages/app/src/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'root',
          environment: 'node',
          include: ['tests/**/*.test.ts'],
        },
      },
      ...(integration
        ? [
            {
              test: {
                name: 'sc-core-integration',
                environment: 'node',
                include: ['packages/sc-core/src/**/*.integration.test.ts'],
                testTimeout: 120_000,
                hookTimeout: 120_000,
                fileParallelism: false,
              },
            },
          ]
        : []),
    ],
  },
})
