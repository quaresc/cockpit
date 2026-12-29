import { expect, test } from 'claude-code/testing'

import { LINEAR } from '../hooks/config'
import { callRecipe, capture, fillArgs, listAt, pick } from '../hooks/platform'
import { composedId, readTickets } from '../hooks/tickets'

// The GitHub Issues connector: an issue is owner, repo and number, which the mapping carries through cockpit's one id.
const GITHUB = {
  enabled: true,
  name: 'GitHub Issues',
  server: 'github',
  keys: [],
  urlTemplate: '',
  idPattern: 'github.com/{owner}/{repo}/issues/{number}',
  idTemplate: '{owner}/{repo}#{number}',
  tools: {},
  fields: {},
  statusTypes: {},
}

test('a GitHub issue reads as owner/repo#number and gives its parts back', () => {
  expect(composedId(GITHUB, 'https://github.com/acme/api/issues/22')).toBe('acme/api#22')
  expect(composedId(GITHUB, 'https://gitlab.com/acme/api/-/issues/22')).toBeUndefined()
  const parts = capture(GITHUB.idTemplate, 'acme/api#22')
  expect(parts).toEqual({ owner: 'acme', repo: 'api', number: 22 })
  expect(fillArgs({ owner: '{owner}', repo: '{repo}', issue_number: '{number}' }, parts!)).toEqual({ owner: 'acme', repo: 'api', issue_number: 22 })
})

test('a template whose literal pieces are missing reads nothing', () => {
  expect(capture('{owner}/{repo}#{number}', 'ENG-1')).toBeUndefined()
  expect(capture('{owner}/{repo}#{number}', 'acme/api#')).toBeUndefined()
})

// Claude Code keeps an answer too long for the model in a file and answers with its path: older versions in one
// sentence, newer ones in a <persisted-output> block with a preview. Either way, on any system, the whole answer is read from the file.
test('an answer Claude Code saved to a file is read whole, in either way it says so', async () => {
  const issues = { issues: { nodes: [{ key: 'ENG-1' }, { key: 'ENG-2' }] } }
  const saved = '/home/me/.claude/projects/acme/0f3c/tool-results/toolu_plugin_1.txt'
  const onWindows = 'C:\\Users\\me\\.claude\\projects\\acme\\0f3c\\tool-results\\toolu_plugin_1.txt'
  const answers = [
    [`Error: result (52,000 characters) exceeds maximum allowed tokens. Output has been saved to ${saved}`, saved],
    [`<persisted-output>\nOutput too large (49.6KB). Full output saved to: ${saved}\n\nPreview (first 2KB):\n{"issues":{"nodes":[{"key":"ENG-1"}\n...\n</persisted-output>`, saved],
    [`<persisted-output>\nOutput too large (49.6KB). Full output saved to: ${onWindows}\n\nPreview (first 2KB):\n...\n</persisted-output>`, onWindows],
  ]
  for (const [answer, path] of answers) {
    const read: string[] = []
    const $ = {
      mcp: { call: async () => ({ isError: false, content: [{ type: 'text', text: answer }] }) },
      fs: {
        read: async (file: string) => {
          read.push(file)
          return JSON.stringify(issues)
        },
      },
    } as unknown as Parameters<typeof callRecipe>[0]
    expect(await callRecipe($, 'jira', { tool: 'search', args: {} })).toEqual(issues)
    expect(read).toEqual([path])
  }
})

// A session whose Linear connector answers `answers` by tool and lists `tools`; any other call is refused as Claude Code does.
const session = (answers: Record<string, unknown>, tools: string[]) => {
  const called: string[] = []
  const $ = {
    mcp: {
      call: async (server: string, tool: string) => {
        called.push(tool)
        if (!(tool in answers)) throw new Error(`$.mcp.call: no connected MCP tool "${tool}" on a server named "${server}"`)
        return { isError: false, content: [{ type: 'text', text: JSON.stringify(answers[tool]) }] }
      },
    },
    tool: { list: async () => tools.map(name => ({ name })) },
  } as unknown as Parameters<typeof readTickets>[0]
  return { $, called }
}
const refused = (read: Promise<unknown>) => read.then(() => '', (err: Error) => err.message)

test("claude.ai's Linear connector is read through its own tools when it lacks Linear's", async () => {
  const issue = { id: 'uuid-1', identifier: 'ENG-412', title: 'Daily quotas', url: 'https://linear.app/acme/issue/ENG-412/daily-quotas', status: 'In Progress', statusType: 'started' }
  const answers = {
    ListIssues: { page: { hasMore: false }, issues: [{ ...issue, parentIssue: { id: 'uuid-2', identifier: 'ENG-400' }, project: { id: 'uuid-3', name: 'Quotas' } }] },
    RetrieveEntities: { entities: [{ ...issue, description: 'See the runbook', attachments: [], pullRequests: [{ id: 'uuid-4', url: 'https://github.com/acme/api/pull/2198' }] }] },
  }
  const { $, called } = session(answers, ['mcp__claude_ai_Linear__ListIssues', 'mcp__claude_ai_Linear__RetrieveEntities'])
  const mine = await readTickets($, LINEAR, 'listMine')
  const row = listAt(mine.answer, mine.fields.tickets)[0]
  const read = (['id', 'title', 'status', 'statusType', 'parentId', 'project'] as const).map(name => pick(row, mine.fields[name]))
  expect(read).toEqual(['ENG-412', 'Daily quotas', 'In Progress', 'started', 'ENG-400', 'Quotas'])
  const one = await readTickets($, LINEAR, 'get', { ticket: 'ENG-412' })
  expect((['id', 'title', 'description'] as const).map(name => pick(one.answer, one.fields[name]))).toEqual(['ENG-412', 'Daily quotas', 'See the runbook'])
  expect(listAt(one.answer, one.fields.pulls).map(p => pick(p, one.fields.attachmentUrl))).toEqual(['https://github.com/acme/api/pull/2198'])
  expect(called).toEqual(['list_issues', 'ListIssues', 'get_issue', 'RetrieveEntities'])
})

test('a connector that still has the tools of the mapping is read through them', async () => {
  const { $, called } = session({ list_issues: { issues: [{ id: 'ENG-1' }] } }, ['mcp__claude_ai_Linear__list_issues'])
  const { answer, fields } = await readTickets($, LINEAR, 'listMine')
  expect(pick(listAt(answer, fields.tickets)[0], fields.id)).toBe('ENG-1')
  expect(called).toEqual(['list_issues'])
})

test('a connected server without the tool says so, one still connecting or signed out is asked again later', async () => {
  const other = session({}, ['mcp__claude_ai_Linear__search'])
  expect(await refused(readTickets(other.$, LINEAR, 'listMine'))).toBe('tool list_issues not found')
  for (const tools of [[], ['mcp__claude_ai_Linear__authenticate', 'mcp__claude_ai_Linear__complete_authentication'], ['mcp__claude_ai_Linear_2__search']]) {
    expect(await refused(readTickets(session({}, tools).$, LINEAR, 'listMine'))).toContain('no connected MCP tool')
  }
  const own = { ...LINEAR, name: 'Jira', server: 'jira', tools: { listMine: { tool: 'search_issues' } } }
  const jira = session({}, ['mcp__jira__find'])
  expect(await refused(readTickets(jira.$, own, 'listMine'))).toBe('tool search_issues not found')
  expect(jira.called).toEqual(['search_issues'])
})
