import { expect, test } from 'claude-code/testing'

import { dated, isArchived, isFresh, keptDates, latestDate, liveArchived, messagesOf, threadFile, threadOf, toPeek, unescape } from '../hooks/mail'
import { text } from '../hooks/platform'
import { checkRequest } from '../hooks/protocol'

// Claude's Gmail connector answers search_threads with threads and, in the summary view, their latest message.
const GMAIL = {
  enabled: true,
  name: 'Gmail',
  server: 'claude.ai Gmail',
  tools: {
    listInbox: { tool: 'search_threads', args: { query: 'in:inbox', view: 'THREAD_VIEW_SUMMARY' } },
    listUnread: { tool: 'search_threads', args: { query: 'in:inbox is:unread', view: 'THREAD_VIEW_SUMMARY' } },
    peek: { tool: 'get_thread', args: { threadId: '{thread}', messageFormat: 'METADATA_ONLY' } },
  },
  fields: {
    messages: 'threads[].messages', id: 'threadId', threadId: 'threadId', from: 'sender', fromName: 'addressDisplayNames.0.displayName',
    subject: 'subject', snippet: 'snippet', url: 'viewUrl', date: 'date', unread: 'labelIds', labels: 'labelIds|label_ids',
    thread: 'messages', body: 'plaintextBody|plaintext_body', html: 'htmlBody|html_body',
  },
  urlTemplate: '',
}

test('unread Gmail threads read as the inbox mail, newest first', () => {
  const answer = {
    threads: [
      { id: 't1', messages: [{ threadId: 't1', sender: 'notifications@linear.app', addressDisplayNames: [{ displayName: 'Linear' }], subject: '6 unread',
        snippet: 'You have\n 6   unread', date: '2026-11-04T14:53:22Z', labelIds: ['UNREAD', 'INBOX'], viewUrl: 'https://mail.google.com/#all/t1' }] },
      { id: 't2', messages: [{ threadId: 't2', sender: 'Ana Lima <ana@acme.io>', subject: 'Invitation', snippet: 'Join', date: '2026-11-04T15:00:00Z',
        labelIds: ['INBOX'], viewUrl: 'https://mail.google.com/#all/t2' }] },
    ],
  }
  const messages = dated(messagesOf(GMAIL, answer), {})
  expect(messages.map(m => m.id)).toEqual(['t2', 't1'])
  expect(messages[0]).toMatchObject({ from: 'ana@acme.io', fromName: 'Ana Lima', unread: false })
  expect(messages[1]).toMatchObject({ fromName: 'Linear', snippet: 'You have 6 unread', unread: true, url: 'https://mail.google.com/#all/t1' })
  expect(messages[1]?.labels).toEqual(['UNREAD', 'INBOX'])
})

test('a summary listing with no labels nor dates is unread by the unread listing and dated by a peek', () => {
  // search_threads answers the summary view with id, sender, subject and threadId only.
  const summary = (threadId: string, sender: string, subject: string) => ({ id: threadId, messages: [{ id: `m-${threadId}`, threadId, sender, subject, toRecipients: ['me@acme.example'] }] })
  const inbox = { threads: [summary('t1', 'Priya <priya@example.com>', 'Roadmap'), summary('t2', 'Maya <maya@example.com>', 'Lunch?'), summary('t3', 'Sam <sam@example.com>', 'Retro notes')] }
  const unread = { threads: [summary('t2', 'Maya <maya@example.com>', 'Lunch?')] }
  const listing = messagesOf(GMAIL, inbox, unread)
  expect(listing.map(m => [m.id, m.unread])).toEqual([['t2', true], ['t1', false], ['t3', false]])
  expect(listing.every(m => m.date === '')).toBe(true)
  expect(messagesOf(GMAIL, inbox, { threads: [] }).every(m => !m.unread)).toBe(true)

  // Undated and not yet peeked, the unread thread stays first; a peek dates it by its newest message.
  expect(dated(listing, {}).map(m => m.id)).toEqual(['t2', 't1', 't3'])
  expect(toPeek(listing, { t3: '' }).map(m => m.id)).toEqual(['t2', 't1'])
  const peeked = { id: 't1', messages: [{ id: 'a', sender: 'Priya <priya@example.com>', date: '2026-11-03T09:00:00Z' }, { id: 'b', sender: 'me@acme.example', date: '2026-11-05T09:00:00Z' }] }
  expect(latestDate(GMAIL, peeked)).toBe('2026-11-05T09:00:00Z')
  expect(latestDate(GMAIL, { id: 't3', messages: [] })).toBe('')
  const dates = { t1: '2026-11-05T09:00:00Z', t2: '2026-11-04T09:00:00Z', t3: '', gone: '2026-11-01T09:00:00Z' }
  const messages = dated(listing, dates)
  expect(messages.map(m => [m.id, m.date])).toEqual([['t1', '2026-11-05T09:00:00Z'], ['t2', '2026-11-04T09:00:00Z'], ['t3', '']])
  expect(toPeek(messages, dates)).toEqual([])
  expect(keptDates(dates, listing)).toEqual({ t1: '2026-11-05T09:00:00Z', t2: '2026-11-04T09:00:00Z', t3: '' })
})

test('a Gmail thread reads whole in either case, oldest first, as the mail space keeps it', () => {
  // get_thread with FULL_CONTENT: camelCase as the connector answers, snake_case as it documents its fields.
  const answer = {
    id: 't2',
    messages: [
      { id: 'm2', sender: 'Ana Lima <ana@acme.io>', date: '2026-11-04T15:00:00Z', htmlBody: '<p>Noon?</p>', plaintextBody: 'Noon?' },
      { id: 'm1', sender: 'me@acme.example', date: '2026-11-04T14:00:00Z', plaintext_body: 'Lunch?', html_body: '' },
    ],
  }
  const thread = threadOf(GMAIL, answer)
  expect(thread.map(m => m.id)).toEqual(['m1', 'm2'])
  expect(thread[0]).toMatchObject({ from: 'me@acme.example', fromName: 'me@acme.example', text: 'Lunch?', html: '' })
  expect(thread[1]).toMatchObject({ fromName: 'Ana Lima', html: '<p>Noon?</p>', text: 'Noon?' })
  expect(threadOf({ ...GMAIL, fields: {} }, { from: 'Sam <sam@example.com>', body: 'Hi' })).toMatchObject([{ fromName: 'Sam', text: 'Hi' }])
  expect(threadFile('../a/b:c')).toBe('_a_b_c.json')
})

test('the mail space asks a session for a thread with a mail-get request', () => {
  expect(checkRequest({ type: 'mail-get', label: 'Invitation', message: 't2' })).toEqual({ request: { type: 'mail-get', label: 'Invitation', message: 't2' } })
  expect(checkRequest({ type: 'mail-get', label: 'Invitation' })).toMatchObject({ refusal: expect.stringContaining('mail-get needs message as a string') })
})

test('a kept thread is read again when a reply lands after it, or when reading it failed', () => {
  const date = '2026-11-04T10:00:00Z'
  const at = Date.parse(date)
  expect(isFresh({ at: at + 1 }, { date })).toBe(true)
  expect(isFresh({ at: at - 1 }, { date })).toBe(false)
  expect(isFresh({ at: at + 1, error: 'Gmail timed out' }, { date })).toBe(false)
  expect(isFresh(null, { date })).toBe(false)
})

test('escaped snippets and subjects read as text', () => {
  expect(unescape('haven&#39;t &amp; R&amp;D &lt;3 &#x2019; &bogus;')).toBe("haven't & R&D <3 \u2019 &bogus;")
})

test('an archived message stays out of a listing for ten minutes, under the id a move gave it too', () => {
  const listed = { id: 'm1', from: 'maya@example.com', subject: 'Lunch?', date: '2026-11-04T10:00:00Z' }
  const entry = { ...listed, threadId: 't1', at: 1_000 }
  const archived = liveArchived([entry], 1_000 + 10 * 60_000 - 1)
  expect(isArchived(listed, archived)).toBe(true)
  expect(isArchived({ ...listed, id: 'm1-moved' }, archived)).toBe(true)
  expect(isArchived({ ...listed, date: '2026-11-04T10:05:00Z' }, archived)).toBe(false)
  expect(isArchived({ ...listed, id: 'm1-moved', subject: 'Retro' }, archived)).toBe(false)
  expect(liveArchived([entry], 1_000 + 10 * 60_000)).toEqual([])
  expect(liveArchived(undefined, 5)).toEqual([])
  // A listing with no dates: the id alone tells.
  const undated = [{ id: 't2', from: 'sam@example.com', subject: 'Retro', date: '', at: 1_000 }]
  expect(isArchived({ id: 't2', from: 'sam@example.com', subject: 'Retro', date: '2026-11-05T09:00:00Z' }, undated)).toBe(true)
  expect(isArchived({ id: 't3', from: 'sam@example.com', subject: 'Retro', date: '' }, undated)).toBe(false)
})

test('Outlook senders and dates given as objects read as text', () => {
  const outlook = { ...GMAIL, name: 'Outlook', tools: {}, fields: { messages: 'value', id: 'id', from: 'sender', subject: 'subject', date: 'received', thread: 'messages', body: 'body' } }
  const answer = {
    value: [
      { id: 'a', sender: { emailAddress: { name: 'Maya', address: 'maya@example.com' } }, subject: 'Lunch?', received: { dateTime: '2026-11-04T10:00:00.0000000', timeZone: 'UTC' }, body: 'Noon?' },
      { id: 'b', sender: { name: 'Sam', email: 'sam@example.com' }, subject: 'Retro', received: '2026-11-04T09:00:00Z' },
      { id: 'c', sender: { address: 'leo@example.com' }, subject: 'Review', received: { dateTime: '2026-11-04T08:00:00+01:00' } },
    ],
  }
  expect(messagesOf(outlook, answer).map(m => [m.from, m.fromName, m.date])).toEqual([
    ['maya@example.com', 'Maya', '2026-11-04T10:00:00Z'],
    ['sam@example.com', 'Sam', '2026-11-04T09:00:00Z'],
    ['leo@example.com', 'leo@example.com', '2026-11-04T07:00:00Z'],
  ])
  expect(threadOf(outlook, answer.value[0])).toMatchObject([{ from: 'maya@example.com', fromName: 'Maya', date: '2026-11-04T10:00:00Z', text: 'Noon?' }])
  expect(text({ name: 'Maya' })).toBe('{"name":"Maya"}')
  expect([text(['a', 'b']), text(3), text('x'), text(null)]).toEqual(['a,b', '3', 'x', undefined])
})
