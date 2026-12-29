import { expect, test } from 'claude-code/testing'

import { claudeDir, home, limitsFile, writeAtomic } from '../hooks/config'
import type { Writer } from '../hooks/config'
import { branchFacts, fitWork, fitWords } from '../hooks/sidebar'

const cells = (text: string) => [...text].length

test('the work row keeps the CI progress, tightening and shortening the repo first', async () => {
  const roomy = fitWork('api', 'ENG-4', '● 3/12', 32) ?? ''
  expect(roomy.endsWith('api · ENG-4  ● 3/12')).toBe(true)
  const tight = fitWork('checkout-front', 'ENG-4940', '● 10/12', 32) ?? ''
  expect(tight.endsWith('c-front · ENG-4940 ● 10/12')).toBe(true)
  expect(cells(tight) <= 32).toBe(true)
  expect(fitWork('accounts-console-front', 'ENG-4099', '● 10/12', 20)?.endsWith(' ENG-4099 ● 10/12')).toBe(true)
})

test('a topic drops whole words to fit', async () => {
  expect(fitWords('ops 4120 runbook step 11', 24)).toBe('ops 4120 runbook step 11')
  expect(fitWords('ops 4120 runbook step 11', 22)).toBe('ops 4120 runbook step')
  expect(fitWords('Workspace icon for claude', 24)).toBe('Workspace icon for')
  expect(fitWords('refactoring', 5)).toBe('refactoring')
})

test('a topic whose whole words would leave less than half the room is cut inside, with an ellipsis', async () => {
  const cut = fitWords('review observability-tf#156', 24)
  expect(cut).toBe('review observability-tf…')
  expect(cells(cut) <= 24).toBe(true)
  expect(fitWords('review terraform#1108', 24)).toBe('review terraform#1108')
  expect(cells(fitWords('averyveryverylongsinglewordfirst then more', 12)) <= 12).toBe(true)
})

const PR = { repo: 'api', number: 2198, title: 'Daily quotas', url: 'https://github.com/acme/api/pull/2198', author: 'me', updatedAt: '2026-11-20T10:00:00Z', isDraft: false, isDirect: false, review: null, ci: 'FAILURE', branch: 'me/eng-412-daily-quotas' }

test('the ticket and PR of a branch are facts only when links come from the branch too', async () => {
  expect(branchFacts(false, 'me/eng-412-daily-quotas', PR, undefined, null, ['ENG'])).toEqual({ ticket: null, pr: null })
  expect(branchFacts(true, 'me/eng-412-daily-quotas', PR, undefined, null, ['ENG'])).toEqual({ ticket: 'ENG-412', pr: { number: 2198, url: PR.url, failing: true } })
  const focus = { number: 7, url: 'https://github.com/acme/api/pull/7' }
  expect(branchFacts(false, 'me/eng-412-daily-quotas', PR, focus, null, ['ENG']).pr).toEqual({ number: 7, url: focus.url, failing: false })
  expect(branchFacts(true, undefined, undefined, undefined, null, ['ENG'])).toEqual({ ticket: null, pr: null })
})

const ran = (exitCode: number) => ({ exitCode, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false })

// The engine's file and process calls as a list of steps, `mv` answering `moved`.
const writer = (steps: string[], moved: number, os?: string): Writer => ({
  env: { get: async (name: string) => (name === 'OS' ? os : undefined) },
  fs: {
    write: async (path: string) => void steps.push(`write ${path}`),
    remove: async (path: string) => void steps.push(`remove ${path}`),
    rename: async (from: string, to: string) => {
      steps.push(`rename ${from} ${to}`)
      if (moved !== 0) throw new Error('ENOENT')
    },
  } as Writer['fs'],
  process: {
    run: async (argv: readonly string[]) => {
      steps.push(argv.join(' '))
      return ran(argv[0] === 'mv' ? moved : 0)
    },
  },
})

test('limits.json is written whole: under its own name first, then moved over the old one', async () => {
  const steps: string[] = []
  await writeAtomic(writer(steps, 0), '/home/me/.cache/cockpit/limits.json', '{"at":1,"limits":[]}')
  const tmp = steps[0]?.replace('write ', '') ?? ''
  expect(tmp.startsWith('/home/me/.cache/cockpit/limits.json.')).toBe(true)
  expect(tmp.endsWith('.tmp')).toBe(true)
  expect(steps).toEqual([`write ${tmp}`, `mv -f ${tmp} /home/me/.cache/cockpit/limits.json`])
})

test('a move that fails leaves the last good limits.json and no stray file', async () => {
  const steps: string[] = []
  const failed = await writeAtomic(writer(steps, 1), '/home/me/.cache/cockpit/limits.json', '{}').then(() => false, () => true)
  expect(failed).toBe(true)
  expect(steps.includes('write /home/me/.cache/cockpit/limits.json')).toBe(false)
  expect(steps[2]?.startsWith('rm -f /home/me/.cache/cockpit/limits.json.')).toBe(true)
})

test('on Windows the engine moves and removes files: no program does', async () => {
  const [steps, failing]: [string[], string[]] = [[], []]
  await writeAtomic(writer(steps, 0, 'Windows_NT'), 'C:/me/limits.json', '{}')
  expect(steps.map(s => s.split(' ')[0])).toEqual(['write', 'rename'])
  const failed = await writeAtomic(writer(failing, 1, 'Windows_NT'), 'C:/me/limits.json', '{}').then(() => false, () => true)
  expect(failed).toBe(true)
  expect(failing.map(s => s.split(' ')[0])).toEqual(['write', 'rename', 'remove'])
})

test("each config folder's limits go to a file of their own", async () => {
  const env = (vars: Record<string, string>) => ({ env: { get: async (name: string) => vars[name] } }) as unknown as Parameters<typeof claudeDir>[0]
  expect(await claudeDir(env({ HOME: '/home/me' }))).toBe('/home/me/.claude')
  expect(await claudeDir(env({ USERPROFILE: '/users/me' }))).toBe('/users/me/.claude')
  expect(await claudeDir(env({ HOME: '/home/me', CLAUDE_CONFIG_DIR: '/home/me/.claude-work/' }))).toBe('/home/me/.claude-work')
  expect(limitsFile('/home/me/.claude-work')).toBe('limits/-home-me--claude-work.json')
  expect(limitsFile('/home/me/.claude')).not.toBe(limitsFile('/home/me/.claude-work'))
})

test('the home is HOME, else USERPROFILE, else an error', async () => {
  const envOf = (vars: Record<string, string>) => ({ env: { get: async (name: string) => vars[name] } }) as unknown as Parameters<typeof home>[0]
  expect(await home(envOf({ HOME: '/home/me', USERPROFILE: '/users/me' }))).toBe('/home/me')
  expect(await home(envOf({ USERPROFILE: '/users/me' }))).toBe('/users/me')
  expect(await home(envOf({ HOME: '', USERPROFILE: '/users/me' }))).toBe('/users/me')
  await expect(home(envOf({}))).rejects.toThrow('no home folder')
})
