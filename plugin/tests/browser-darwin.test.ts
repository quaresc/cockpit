import { expect, test } from 'claude-code/testing'

import { openUrl } from '../hooks/browser'

// A file of its own: openUrl keeps the first uname it reads.
test('macOS opens with open', async () => {
  const ran: string[][] = []
  const $ = {
    env: { get: async () => undefined },
    process: {
      run: async (argv: string[]) => {
        ran.push(argv)
        return { exitCode: 0, stdout: 'Darwin\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
      },
    },
  } as unknown as Parameters<typeof openUrl>[0]
  await openUrl($, 'https://example.com')
  expect(ran).toEqual([['uname'], ['open', 'https://example.com']])
})
