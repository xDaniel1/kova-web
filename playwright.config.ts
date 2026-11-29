import { defineConfig, devices } from '@playwright/test'

// Smoke test against the production build, the same files GitHub Pages serves.
// `npm run e2e` runs Chrome only (what the deploy gate uses); `npm run e2e:all` adds
// Firefox, Safari (WebKit) and tablet and phone sizes.
const all = !!process.env.E2E_ALL
// `npm run e2e:live` runs only e2e/live/ (real Google, billed) against E2E_BASE_URL, Chrome only.
// It runs once per deploy of main (deploy.yml), never on pull requests. Every other run mocks Google.
const live = process.env.E2E_LIVE === '1'
const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:4173'

export default defineConfig({
  testDir: live ? 'e2e/live' : 'e2e',
  testIgnore: live ? [] : ['**/live/**'],
  timeout: 60_000,
  // A live failure is not retried: a retry is another billed Google call.
  retries: live ? 0 : process.env.CI || all ? 1 : 0,
  use: { baseURL, permissions: [], serviceWorkers: 'block' },
  projects: [
    { name: 'chrome', use: { ...devices['Desktop Chrome'] } },
    ...(all && !live
      ? [
          { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
          { name: 'safari', use: { ...devices['Desktop Safari'] } },
          { name: 'tablet', use: { ...devices['iPad (gen 7)'] } },
          { name: 'phone-safari', use: { ...devices['iPhone 14'] } },
          { name: 'phone-chrome', use: { ...devices['Pixel 7'] } },
        ]
      : []),
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: 'npx vite preview --port 4173 --strictPort',
        url: 'http://localhost:4173',
        reuseExistingServer: !process.env.CI,
      },
})
