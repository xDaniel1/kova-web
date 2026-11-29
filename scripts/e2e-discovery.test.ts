import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

// The live Google spec (billed) must never be picked up by the mocked runs that CI uses on every
// pull request (npm run e2e, npm run e2e:all), and must be the only thing npm run e2e:live runs.
// Goes through the real npm scripts, so a change to package.json is covered too.
function listed(script: string, env: Record<string, string> = {}): string {
  const r = spawnSync('npm', ['run', '--silent', script, '--', '--list'], { env: { ...process.env, CI: '', E2E_ALL: '', E2E_LIVE: '', E2E_BASE_URL: '', ...env }, encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

describe('e2e test discovery', () => {
  it('mocked runs never include the live Google spec', () => {
    for (const [script, env] of [['e2e', {}], ['e2e:all', {}], ['e2e', { E2E_LIVE: '0' }]] as const) {
      const out = listed(script, env)
      expect(out).toContain('smoke.spec.ts')
      expect(out).not.toMatch(/google\.live\.spec\.ts|[\\/]live[\\/]/)
    }
  }, 60_000)

  it('the live run lists only the live spec, in Chrome', () => {
    const out = listed('e2e:live', { E2E_BASE_URL: 'https://app.kovamaps.com' })
    expect(out).toContain('google.live.spec.ts')
    expect(out).not.toContain('smoke.spec.ts')
    expect(out).toMatch(/Total: 1 test in 1 file/)
  }, 60_000)
})
