import type { EngineInterface } from 'claude-code'

import { isMcpNotReady, notify, shortError } from './ci'
import { cacheDir, loadConfig, writeAtomic } from './config'
import type { Mail } from './config'
import { HUB_FRESH_MS } from './feed'
import { callMapped, listAt, pick, text } from './platform'
import { withLease, writeDoc } from './store'

type $ = EngineInterface

// Unread mail through Claude Code's mail connector, for a mail server the hub does not reach itself: the same `mail`
// document the hub writes (crates/connectors mail.rs), refreshed by one session, and the threads read whole ahead of
// time (or when the mail space asks), kept a week in mail/<id>.json.

const STALE_MS = 2 * 60_000
const MAX_MESSAGES = 50
const MAX_SNIPPET = 200
const MAX_HTML = 400_000
const KEEP_THREADS_MS = 7 * 86_400_000
// How many threads one refresh reads ahead, so a full inbox fills over a few refreshes.
const READ_AHEAD = 10
// How many undated threads one refresh peeks for a date, unread ones and the rest, each once ever.
const PEEK_UNREAD = 15
const PEEK_OTHERS = 15
const KEEP_DATES = 300
// How long an archived message stays out of the listings, while the mail server may still list it.
const ARCHIVED_MS = 10 * 60_000

export type MailMessage = {
  id: string
  threadId: string
  from: string
  fromName: string
  subject: string
  snippet: string
  url: string
  date: string
  unread: boolean
  labels: string[]
}

export type ThreadMessage = { id: string; from: string; fromName: string; date: string; html: string; text: string }
// What the hub keeps of a message it archived, in the `mail` document's `archived`.
export type Archived = { id: string; threadId?: string; from?: string; subject?: string; date?: string; at: number }
// `dates` keeps the date a peek gave each listed thread, as a listing may carry none.
type MailState = { at: number; messages: MailMessage[]; notified: string[]; dates?: Record<string, string>; archived?: Archived[]; error?: string; by?: 'hub' | 'plugin' }

async function readMail($: $): Promise<MailState | null> {
  try {
    return JSON.parse(await $.fs.read(`${await cacheDir($)}/mail.json`)) as MailState
  } catch {
    return null
  }
}

// A mapped sender as text: a string as it is, an object (Outlook's `{emailAddress: {name, address}}`) as
// "Name <address>".
function fromText(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return text(value) ?? ''
  const nested = (value as Record<string, unknown>).emailAddress
  const person = (nested && typeof nested === 'object' ? nested : value) as Record<string, unknown>
  const word = (...keys: string[]) => keys.map(key => person[key]).find((v): v is string => typeof v === 'string') ?? ''
  const [name, address] = [word('name', 'displayName'), word('address', 'email')]
  return name && address ? `${name} <${address}>` : name || address
}

// "Ana Lima <ana@acme.com>" as its address and name.
function sender(from: string): [string, string | undefined] {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/)
  return m ? [m[2]!.trim(), m[1]!.trim() || undefined] : [from.trim(), undefined]
}

// A snippet or subject as the mail server escapes it for HTML (`haven&#39;t`, `R&amp;D`), as plain text.
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
export const unescape = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })

const isoDate = (date: string) => (Number.isNaN(Date.parse(date)) ? date : new Date(date).toISOString().replace(/\.\d{3}Z$/, 'Z'))

// A mapped date as ISO in UTC when it reads as one, else its text. An object (Outlook's `{dateTime, timeZone}`) goes by
// its `dateTime`, taken as UTC when it names no offset.
function dateOf(value: unknown): string {
  const local = value && typeof value === 'object' ? (value as { dateTime?: unknown }).dateTime : undefined
  if (typeof local !== 'string') return isoDate(text(value) ?? '')
  return isoDate(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?$/.test(local) ? `${local.replace(/(\.\d{3})\d+$/, '$1')}Z` : local)
}

const isUnread = (v: unknown) =>
  Array.isArray(v) ? v.some(l => String(l).toUpperCase() === 'UNREAD') : v === true || v === 1 || ['true', 'unread', 'yes', '1'].includes(String(v).toLowerCase())

const listOf = (v: unknown) => (Array.isArray(v) ? v.filter((l): l is string => typeof l === 'string') : [])

// The key a message's thread goes by in `dates` and the unread set: its thread id, else its own.
export const threadKey = (m: Pick<MailMessage, 'id' | 'threadId'>) => m.threadId || m.id

// One listing's messages in its order. A message is unread when the unread listing holds its thread, or when a
// mapped unread field says so; without an unread listing, a mapping with no unread field lists unread mail only.
function listed(mail: Mail, answer: unknown, unreadThreads?: Set<string>): MailMessage[] {
  const f = mail.fields
  const out: MailMessage[] = []
  for (const raw of listAt(answer, f.messages)) {
    const id = text(pick(raw, f.id))
    if (!id) continue
    const threadId = text(pick(raw, f.threadId)) ?? ''
    const [address, named] = sender(fromText(pick(raw, f.from)))
    const flagged = Boolean(f.unread) && isUnread(pick(raw, f.unread))
    out.push({
      id,
      threadId,
      from: address,
      fromName: text(pick(raw, f.fromName)) || named || address,
      subject: unescape(text(pick(raw, f.subject)) ?? ''),
      snippet: unescape(text(pick(raw, f.snippet)) ?? '').split(/\s+/).join(' ').trim().slice(0, MAX_SNIPPET),
      url: text(pick(raw, f.url)) || mail.urlTemplate.replace('{id}', id).replace('{threadId}', threadId),
      date: dateOf(pick(raw, f.date)),
      unread: unreadThreads ? unreadThreads.has(threadId || id) || flagged : !f.unread || flagged,
      labels: listOf(pick(raw, f.labels)),
    })
  }
  return out
}

// The inbox as listed: the unread listing's messages first when there is one, then the inbox's others, each once.
export function messagesOf(mail: Mail, inbox: unknown, unread?: unknown): MailMessage[] {
  const unreadThreads = unread === undefined ? undefined : new Set(listed(mail, unread).map(threadKey))
  const out = unread === undefined ? [] : listed(mail, unread, unreadThreads)
  const seen = new Set(out.map(m => m.id))
  for (const m of listed(mail, inbox, unreadThreads)) {
    if (seen.has(m.id)) continue
    seen.add(m.id)
    out.push(m)
  }
  return out
}

// The messages with their threads' kept dates where they had none, newest first, the undated after the dated in the
// order they were listed, at most fifty.
export function dated(messages: MailMessage[], dates: Record<string, string>): MailMessage[] {
  return messages
    .map(m => (m.date || !dates[threadKey(m)] ? m : { ...m, date: dates[threadKey(m)]! }))
    .sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0))
    .slice(0, MAX_MESSAGES)
}

// The undated messages a refresh peeks for a date: the first unread ones and the first others, never a thread peeked
// before, as `dates` holds it even when the peek gave none.
export function toPeek(messages: MailMessage[], dates: Record<string, string>): MailMessage[] {
  const out: MailMessage[] = []
  let [unread, others] = [PEEK_UNREAD, PEEK_OTHERS]
  for (const m of messages) {
    if (m.date || threadKey(m) in dates) continue
    if (m.unread ? unread-- > 0 : others-- > 0) out.push(m)
  }
  return out
}

// The newest date in a peeked thread, '' when it has none.
export const latestDate = (mail: Mail, answer: unknown) => threadOf(mail, answer).at(-1)?.date ?? ''

// The kept dates for the listed threads only, at most a few hundred.
export function keptDates(dates: Record<string, string>, messages: MailMessage[]): Record<string, string> {
  const keys = new Set(messages.map(threadKey))
  return Object.fromEntries(Object.entries(dates).filter(([key]) => keys.has(key)).slice(0, KEEP_DATES))
}

// The archived entries still in force at `now`.
export const liveArchived = (archived: Archived[] | undefined, now: number) => (archived ?? []).filter(a => now - (a.at ?? 0) < ARCHIVED_MS)

// Whether an archived entry is this listed message: the same date under the same id, or under the same sender and
// subject, as a move may give it a new id. An entry with no date goes by its id alone.
export function isArchived(m: Pick<MailMessage, 'id' | 'from' | 'subject' | 'date'>, archived: Archived[]) {
  return archived.some(a => (a.date ? a.date === m.date && (a.id === m.id || (a.from === m.from && a.subject === m.subject)) : a.id === m.id))
}

let inflight: Promise<void> | undefined

export function refreshMail($: $, isForced = false) {
  inflight ??= (async () => {
    try {
      const { mail } = await loadConfig($)
      if (!mail.enabled || !mail.server || !mail.tools.listInbox?.tool) return
      const prev = await readMail($)
      // The hub keeps mail.json while it reaches the mail server itself.
      if (prev?.by === 'hub' && Date.now() - prev.at < HUB_FRESH_MS) return
      const every = Math.max(15, Number((await loadConfig($)).refresh?.mail ?? 60)) * 1000
      if (!isForced && prev && Date.now() - prev.at < Math.min(every, STALE_MS)) return
      await withLease($, 'mail', async () => {
        const dates = { ...(prev?.dates ?? {}) }
        const listing = await (async () => {
          const inbox = await callMapped($, mail, 'listInbox')
          const unread = mail.tools.listUnread?.tool ? await callMapped($, mail, 'listUnread') : undefined
          return messagesOf(mail, inbox, unread)
        })().catch(async (err: Error) => {
          if (!isMcpNotReady(err)) await writeDoc($, 'mail', { ...(prev ?? { messages: [], notified: [] }), at: prev?.at ?? 0, error: `${mail.name} ${shortError(err)}` })
          return null
        })
        if (!listing) return
        if (mail.tools.peek?.tool) {
          for (const m of toPeek(listing, dates)) {
            const key = threadKey(m)
            dates[key] = await callMapped($, mail, 'peek', { message: m.id, thread: key })
              .then(answer => latestDate(mail, answer))
              .catch(() => '')
          }
        }
        // What the hub archived while this listing ran counts too, so it is read again here.
        const archived = liveArchived((await readMail($))?.archived, Date.now())
        const messages = dated(listing, dates).filter(m => !isArchived(m, archived))
        const unread = messages.filter(m => m.unread).map(m => m.id)
        const known = new Set(prev?.notified ?? [])
        // Only mail newer than any listed before: a longer listing brings older unread mail in, which is not news.
        const newest = Math.max(0, ...(prev?.messages ?? []).map(m => Date.parse(m.date) || 0))
        const fresh = prev ? messages.filter(m => m.unread && !known.has(m.id) && (Date.parse(m.date) || 0) > newest) : []
        await writeDoc($, 'mail', { at: Date.now(), messages, notified: unread, dates: keptDates(dates, listing), by: 'plugin', ...(archived.length ? { archived } : {}) })
        if (fresh.length > 3) await notify($, `✉️ ${fresh.length} new mails`, fresh.slice(0, 3).map(m => `${m.fromName}: ${m.subject}`).join('\n'), 'space:mail')
        else for (const m of fresh) await notify($, `✉️ ${m.fromName}`, m.subject || m.snippet, `mail:${m.id}`)
        await readAhead($, messages)
      })
    } finally {
      inflight = undefined
    }
  })()
  return inflight
}

// A mail request from the inbox (archive, mark read) through the connector, and the message gone or read in mail.json.
// An archive that fails forgets its archived entry, so the next listing brings the message back.
export async function mailRequest($: $, kind: 'mail-archive' | 'mail-read', id: string) {
  const { mail } = await loadConfig($)
  const state = await readMail($)
  // The hub took an archived message out of the list already: its entry still knows the thread.
  const thread = (state?.messages.find(m => m.id === id) ?? state?.archived?.find(a => a.id === id))?.threadId
  try {
    await callMapped($, mail, kind === 'mail-archive' ? 'archive' : 'markRead', { message: id, thread: thread || id })
  } catch (err) {
    const archived = (await readMail($))?.archived
    if (kind === 'mail-archive' && archived?.some(a => a.id === id)) {
      await writeDoc($, 'mail', { archived: archived.filter(a => a.id !== id) }, 'patch').catch(() => undefined)
      void refreshMail($, true).catch(() => undefined)
    }
    throw err
  }
  const after = await readMail($)
  if (!after) return
  const messages = kind === 'mail-archive' ? after.messages.filter(m => m.id !== id) : after.messages.map(m => (m.id === id ? { ...m, unread: false } : m))
  await writeDoc($, 'mail', { messages }, 'patch')
}

// A `get` answer as the thread, oldest first: the messages at the `thread` field, else the answer as one message.
export function threadOf(mail: Mail, answer: unknown): ThreadMessage[] {
  const f = mail.fields
  const listed = f.thread ? listAt(answer, f.thread) : []
  const raws = listed.length ? listed : [answer]
  return raws
    .map(raw => {
      const [address, named] = sender(fromText(pick(raw, f.from ?? 'from')))
      return {
        id: text(pick(raw, 'id')) ?? '',
        from: address,
        fromName: text(pick(raw, f.fromName)) || named || address,
        date: dateOf(pick(raw, f.date ?? 'date')),
        html: (text(pick(raw, f.html ?? 'html')) ?? '').slice(0, MAX_HTML),
        text: text(pick(raw, f.body ?? 'body')) ?? '',
      }
    })
    .filter(m => m.html || m.text || m.from)
    .sort((a, b) => (Date.parse(a.date) || 0) - (Date.parse(b.date) || 0))
}

// Whether a kept thread holds the message: read without error since its date, as a reply landing makes it stale.
export const isFresh = (doc: { at: number; error?: string } | null, m: Pick<MailMessage, 'date'>) => Boolean(doc && !doc.error && doc.at >= (Date.parse(m.date) || 0))

async function keptFresh($: $, m: MailMessage) {
  const doc = await $.fs.read(`${await cacheDir($)}/mail/${threadFile(m.id)}`).then(t => JSON.parse(t) as { at: number; error?: string }).catch(() => null)
  return isFresh(doc, m)
}

// The threads of the listed messages read ahead, so opening one is instant: the unread first, then the newest, a few
// per refresh.
async function readAhead($: $, messages: MailMessage[]) {
  const { mail } = await loadConfig($)
  if (!mail.tools.get?.tool) return
  let read = 0
  for (const m of [...messages].sort((a, b) => Number(b.unread) - Number(a.unread))) {
    if (read >= READ_AHEAD) return
    if (await keptFresh($, m)) continue
    read++
    await mailGet($, m.id).catch(() => undefined)
  }
}

// The file a message's thread is kept in, safe whatever its id holds; the hub names it the same (connectors mail.rs).
export const threadFile = (id: string) => `${id.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')}.json`

// A thread the mail space asked for, read whole through the connector into mail/<id>.json, where the space picks it up;
// a failure is kept there too, so the space says why. Threads older than a week go.
export async function mailGet($: $, id: string) {
  const { mail } = await loadConfig($)
  const dir = `${await cacheDir($)}/mail`
  await $.process.run(['mkdir', '-p', dir])
  for (const entry of await $.fs.list(dir).catch(() => [])) {
    if (entry.kind === 'file' && Date.now() - entry.mtimeMs > KEEP_THREADS_MS) await $.process.run(['rm', '-f', `${dir}/${entry.name}`])
  }
  const listed = (await readMail($))?.messages.find(m => m.id === id)
  const path = `${dir}/${threadFile(id)}`
  try {
    const answer = await callMapped($, mail, 'get', { message: id, thread: listed?.threadId || id })
    await writeAtomic($, path, JSON.stringify({ at: Date.now(), id, messages: threadOf(mail, answer) }))
  } catch (err) {
    await writeAtomic($, path, JSON.stringify({ at: Date.now(), id, messages: [], error: `${mail.name} ${shortError(err as Error)}` }))
    throw err
  }
}
