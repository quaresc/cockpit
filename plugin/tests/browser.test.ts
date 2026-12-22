import { expect, test } from 'claude-code/testing'

import { browse, openUrl } from '../hooks/browser'
import { present } from '../hooks/show'

const HOME = 'C:/Users/me'
const PAGE = `${HOME}/.cache/cockpit/show/quota.html`
const WINDOWS = { HOME, OS: 'Windows_NT' }

// Just what opening a page reaches for: env, files and the process run.
function fake(env: Record<string, string>, open: () => number = () => 0) {
  const ran: string[][] = []
  const $ = {
    env: { get: async (name: string) => env[name] },
    fs: {
      read: async () => {
        throw new Error('ENOENT')
      },
      write: async () => undefined,
      stat: async () => {
        throw new Error('ENOENT')
      },
    },
    process: {
      run: async (argv: string[]) => {
        ran.push(argv)
        const exitCode = argv[0] === 'uname' ? 0 : open()
        return { exitCode, stdout: argv[0] === 'uname' ? 'Linux\n' : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
      },
    },
  } as unknown as Parameters<typeof openUrl>[0]
  return { $, ran }
}

test('Windows opens a web link and a cockpit page with rundll32, and no uname', async () => {
  const { $, ran } = fake(WINDOWS)
  await openUrl($, 'https://example.com/?a=1&b=2')
  await openUrl($, PAGE)
  expect(ran).toEqual([
    ['rundll32', 'url.dll,FileProtocolHandler', 'https://example.com/?a=1&b=2'],
    ['rundll32', 'url.dll,FileProtocolHandler', PAGE],
  ])
})

test('Windows refuses anything that could start a program', async () => {
  const { $, ran } = fake(WINDOWS)
  const cache = `${HOME}/.cache/cockpit`
  const targets = [
    'C:/Windows/System32/calc.exe',
    'C:/x.exe?https://example.com',
    'file:///C:/x.html',
    'ms-settings:display',
    `${HOME}/evil.html`,
    `${cache}/evil/x.html`,
    `${cache}/show/../x.html`,
    `${cache}/show/x.hta`,
    `${cache}/show/x.html.exe`,
  ]
  for (const target of targets) {
    const refused = await openUrl($, target).then(() => '', (error: Error) => error.message)
    expect(refused).toContain('not a web link or a cockpit page')
  }
  expect(ran).toEqual([])
})

// Before any other test that loads the config, which is kept for a while.
test('Windows opens a page itself even with the herdr plugin there', async () => {
  const { $, ran } = fake(WINDOWS)
  const withHerdr = { ...$, fs: { ...$.fs, stat: async () => ({}) }, session: { id: async () => 's1' } } as unknown as typeof $
  await browse(withHerdr, PAGE)
  expect(ran).toEqual([['rundll32', 'url.dll,FileProtocolHandler', PAGE]])
})

test('elsewhere the opener is as uname says', async () => {
  const { $, ran } = fake({ HOME })
  await openUrl($, 'https://example.com')
  expect(ran).toEqual([['uname'], ['xdg-open', 'https://example.com']])
})

const spec = { title: 'Quota', at: 0, placement: 'browser' as const, blocks: [{ type: 'markdown', text: 'hi' }] }

test('a page that opens says so', async () => {
  expect(await present(fake(WINDOWS).$, 'quota', spec, undefined)).toEqual({ result: 'Opened the quota page in the browser beside this session.' })
})

test('a page that does not open is a message with its path, not a throw', async () => {
  const rejects = fake(WINDOWS, () => {
    throw new Error('cannot start rundll32')
  })
  expect(await present(rejects.$, 'quota', spec, undefined)).toEqual({ deny: `The quota page is at ${PAGE}, but it did not open: cannot start rundll32` })
  const fails = fake(WINDOWS, () => 1)
  expect(await present(fails.$, 'quota', spec, undefined)).toEqual({ deny: `The quota page is at ${PAGE}, but it did not open: exit 1` })
})
