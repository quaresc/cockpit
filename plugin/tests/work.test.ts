import { expect, test } from 'claude-code/testing'

const plain = (path: string) => path.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')

const HOME = '/home/me'
const REPO = `${HOME}/code/api`
const CLAUDE_TREE = `${REPO}/.claude/worktrees/fix`
const HERDR_TREE = `${HOME}/.herdr/worktrees/api/me-eng-4`
const FOLDERS = [`${HOME}/code`, REPO, `${REPO}/src`, CLAUDE_TREE, `${CLAUDE_TREE}/src`, HERDR_TREE, `${HERDR_TREE}/src`]

// git's answers for the three checkouts: the main one, a Claude Code worktree inside it, a herdr worktree outside.
const ran = (exitCode: number, stdout = '', stderr = '') => ({ exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false })

const git = (args: readonly string[]) => {
  const dir = args[args.indexOf('-C') + 1] ?? ''
  const top = [CLAUDE_TREE, HERDR_TREE, REPO].find(t => dir === t || dir.startsWith(`${t}/`))
  if (!top) return ran(128, '', 'not a git repository')
  if (args.includes('--show-toplevel')) return ran(0, `${top}\n`)
  if (args.includes('get-url')) return ran(0, 'git@github.com:o/api.git\n')
  if (args.includes('--show-current')) return ran(0, `${top === REPO ? 'main' : 'me/eng-4'}\n`)
  return ran(0)
}

test('a session follows the checkout its tools touch, worktrees included', async ($, on) => {
  on('env.get', (_, e) => ({ value: (e as { name?: string }).name === 'HOME' ? HOME : undefined }))
  on('fs.read', (_, e) => {
    const path = plain((e as { path?: string }).path ?? '')
    if (path.endsWith('/.config/cockpit/config.json')) return { value: JSON.stringify({ reposDir: '~/code', tickets: { enabled: false } }) }
    throw new Error('ENOENT')
  })
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e) => {
    const path = plain((e as { path?: string }).path ?? '')
    if (FOLDERS.includes(path)) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } }
    throw new Error('ENOENT')
  })
  on('process.run', (_, e) => ({ value: e.argv[0] === 'git' ? git(e.argv) : ran(0) }))
  on('tool.call', () => ({ result: {} }))
  // The kit keeps $.state beneath this hook: each write of the session's checkout is seen on its way down.
  let seen: unknown = null
  on('state.set', ($, e, next) => {
    const set = e as unknown as { key?: string; value?: unknown }
    if (set.key === 'work') seen = set.value
    return next(e)
  })
  const work = async () => seen

  await $.tool.call({ tool: 'Read', file_path: `${REPO}/src/a.ts` })
  expect(await work()).toEqual({ repo: 'api', dir: REPO, branch: 'main' })

  await $.tool.call({ tool: 'Edit', file_path: `${CLAUDE_TREE}/src/a.ts`, old_string: 'a', new_string: 'b' })
  expect(await work()).toEqual({ repo: 'api', dir: CLAUDE_TREE, branch: 'me/eng-4' })

  await $.tool.call({ tool: 'Bash', command: `cd ~/.herdr/worktrees/api/me-eng-4/src && ls` })
  expect(await work()).toEqual({ repo: 'api', dir: HERDR_TREE, branch: 'me/eng-4' })
})

test('a session started outside the repos folder follows its own folder again after a visit to another repo', async ($, on) => {
  const OWN = `${HOME}/dotfiles`
  const own = (args: readonly string[]) => {
    const dir = plain(args[args.indexOf('-C') + 1] ?? '')
    if (!(dir === OWN || dir.startsWith(`${OWN}/`))) return git(args)
    if (args.includes('--show-toplevel')) return ran(0, `${OWN}\n`)
    if (args.includes('get-url')) return ran(0, 'git@github.com:o/dotfiles.git\n')
    return ran(0, 'main\n')
  }
  on('env.get', (_, e) => ({ value: (e as { name?: string }).name === 'HOME' ? HOME : undefined }))
  on('session.cwd', () => ({ value: OWN }))
  on('fs.read', (_, e) => {
    const path = plain((e as { path?: string }).path ?? '')
    if (path.endsWith('/.config/cockpit/config.json')) return { value: JSON.stringify({ reposDir: '~/code', tickets: { enabled: false } }) }
    throw new Error('ENOENT')
  })
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e) => {
    const path = plain((e as { path?: string }).path ?? '')
    if ([...FOLDERS, OWN, `${OWN}/herdr`].includes(path)) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } }
    throw new Error('ENOENT')
  })
  on('process.run', (_, e) => ({ value: e.argv[0] === 'git' ? own(e.argv) : ran(0) }))
  on('tool.call', () => ({ result: {} }))
  let seen: unknown = null
  on('state.set', ($, e, next) => {
    const set = e as unknown as { key?: string; value?: unknown }
    if (set.key === 'work') seen = set.value
    return next(e)
  })

  await $.tool.call({ tool: 'Read', file_path: `${REPO}/src/a.ts` })
  expect(seen).toEqual({ repo: 'api', dir: REPO, branch: 'main' })

  await $.tool.call({ tool: 'Bash', command: `cd ~/dotfiles/herdr && ls` })
  expect(seen).toEqual({ repo: 'dotfiles', dir: OWN, branch: 'main' })
})

test('a session follows a checkout named with backslashes or an MSYS drive path', async ($, on) => {
  // Off Windows the test kit resolves `F:/code/api` under its working dir: match from the drive on.
  const drive = (path: string) => plain(path.replace(/^.*[\\/](?=[A-Za-z]:[\\/])/, ''))
  const WIN = 'F:/code/api'
  const WIN2 = 'F:/code/web'
  on('env.get', (_, e) => ({ value: ({ HOME: 'C:/Users/me', OS: 'Windows_NT' } as Record<string, string>)[(e as { name?: string }).name ?? ''] }))
  on('fs.read', (_, e) => {
    if (plain((e as { path?: string }).path ?? '').endsWith('/.config/cockpit/config.json')) return { value: JSON.stringify({ reposDir: 'F:/code', tickets: { enabled: false } }) }
    throw new Error('ENOENT')
  })
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e) => {
    if ([WIN, `${WIN}/src`, WIN2].map(plain).includes(drive((e as { path?: string }).path ?? ''))) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } }
    throw new Error('ENOENT')
  })
  on('process.run', (_, e) => {
    if (e.argv[0] !== 'git') return { value: ran(0) }
    const dir = plain(e.argv[e.argv.indexOf('-C') + 1] ?? '')
    const top = [WIN, WIN2].find(t => dir === plain(t) || dir.startsWith(`${plain(t)}/`))
    if (!top) return { value: ran(128, '', 'not a git repository') }
    if (e.argv.includes('--show-toplevel')) return { value: ran(0, `${top}\n`) }
    if (e.argv.includes('get-url')) return { value: ran(0, `git@github.com:o/${top.split('/').pop()}.git\n`) }
    return { value: ran(0) }
  })
  on('tool.call', () => ({ result: {} }))
  let seen: unknown = null
  on('state.set', ($, e, next) => {
    const set = e as unknown as { key?: string; value?: unknown }
    if (set.key === 'work') seen = set.value
    return next(e)
  })

  await $.tool.call({ tool: 'Read', file_path: String.raw`F:\code\api\src\a.ts` })
  expect(seen).toEqual({ repo: 'api', dir: WIN, branch: '' })

  await $.tool.call({ tool: 'Bash', command: 'cd /f/code/web && ls' })
  expect(seen).toEqual({ repo: 'web', dir: WIN2, branch: '' })
})

test("a checkout's branch is the one this session last saw there, not one another session switched it to", async ($, on) => {
  // The branch git answers now: another session sharing the checkout switches it.
  let checkedOut = 'me/eng-1'
  let own = `${HOME}/code`
  on('env.get', (_, e) => ({ value: (e as { name?: string }).name === 'HOME' ? HOME : undefined }))
  on('session.cwd', () => ({ value: own }))
  on('fs.read', (_, e) => {
    const path = plain((e as { path?: string }).path ?? '')
    if (path.endsWith('/.config/cockpit/config.json')) return { value: JSON.stringify({ reposDir: '~/code', tickets: { enabled: false } }) }
    throw new Error('ENOENT')
  })
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e) => {
    const path = plain((e as { path?: string }).path ?? '')
    if (FOLDERS.includes(path)) return { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } }
    throw new Error('ENOENT')
  })
  on('process.run', (_, e) => ({ value: e.argv[0] !== 'git' ? ran(0) : e.argv.includes('--show-current') ? ran(0, `${checkedOut}\n`) : git(e.argv) }))
  on('tool.call', () => ({ result: {} }))
  let seen: unknown = null
  on('state.set', ($, e, next) => {
    const set = e as unknown as { key?: string; value?: unknown }
    if (set.key === 'work') seen = set.value
    return next(e)
  })

  await $.tool.call({ tool: 'Bash', command: 'git -C ~/code/api status --short' })
  expect(seen).toEqual({ repo: 'api', dir: REPO, branch: 'me/eng-1' })

  checkedOut = 'me/eng-2'
  await $.tool.call({ tool: 'Bash', command: 'ls /tmp' })
  expect(seen).toEqual({ repo: 'api', dir: REPO, branch: 'me/eng-1' })

  await $.tool.call({ tool: 'Bash', command: 'git -C ~/code/api log -1' })
  expect(seen).toEqual({ repo: 'api', dir: REPO, branch: 'me/eng-2' })

  // In a session started in the checkout, a command naming no path runs there.
  own = REPO
  checkedOut = 'me/eng-3'
  await $.tool.call({ tool: 'Bash', command: 'git switch -c me/eng-3' })
  expect(seen).toEqual({ repo: 'api', dir: REPO, branch: 'me/eng-3' })
})
