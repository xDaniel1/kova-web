import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

// The live Google spec (billed) must never be picked up by the mocked runs that CI uses on every
// pull request (npm run e2e, npm run e2e:all), and must be the only thing npm run e2e:live runs.
function listed(env: Record<string, string>, args: string[] = []): string {
  const r = spawnSync('npx', ['playwright', 'test', '--list', ...args], { env: { ...process.env, CI: '', E2E_ALL: '', E2E_LIVE: '', E2E_BASE_URL: '', ...env }, encoding: 'utf8' })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

describe('e2e test discovery', () => {
  it('mocked runs never include the live Google spec', () => {
    for (const env of [{}, { E2E_ALL: '1' }]) {
      const out = listed(env)
      expect(out).toContain('smoke.spec.ts')
      expect(out).not.toContain('live')
    }
  }, 60_000)

  it('the live run lists only the live spec, in Chrome', () => {
    const out = listed({ E2E_LIVE: '1', E2E_BASE_URL: 'https://app.kovamaps.com' }, ['--project=chrome'])
    expect(out).toContain('google.live.spec.ts')
    expect(out).not.toContain('smoke.spec.ts')
    expect(out).toMatch(/Total: 1 test in 1 file/)
  }, 60_000)
})
