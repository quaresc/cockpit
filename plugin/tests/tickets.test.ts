import { expect, test } from 'claude-code/testing'

import { callRecipe, capture, fillArgs } from '../hooks/platform'
import { composedId } from '../hooks/tickets'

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
