import { defineConfig, devices } from '@playwright/test'
import * as dotenv from 'dotenv'

// Load .env so COGNITO_USERNAME / COGNITO_PASSWORD / E2E_BASE_URL are available
dotenv.config()

if (!process.env.E2E_BASE_URL) throw new Error('Set E2E_BASE_URL in .env (e.g. https://chat.example.com)')

// The browser follows the standard proxy variables on its own, but Playwright's Node-side
// requests (route.fetch, route.continue) only use `proxy` from this config, so pass them on.
const proxyServer = process.env.E2E_PROXY ?? process.env.HTTPS_PROXY ?? process.env.https_proxy
const proxyBypass = process.env.NO_PROXY ?? process.env.no_proxy

export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,    // generous — Bedrock + web search can be slow
  retries: 1,
  reporter: [['list'], ['html', { open: 'never' }]],

  use: {
    baseURL: process.env.E2E_BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...(proxyServer ? { proxy: { server: proxyServer, ...(proxyBypass ? { bypass: proxyBypass } : {}) } } : {}),
  },

  projects: [
    {
      name: 'setup',
      testMatch: /auth\.setup\.ts/,
    },
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        storageState: '.auth/state.json',
      },
      dependencies: ['setup'],
    },
  ],
})
