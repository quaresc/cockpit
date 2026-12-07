import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionStartInput } from 'claude-code'

import { activityOf, logActivity } from './activity'
import { maybeBrief } from './brief'
import { processRequests, refreshCi } from './ci'
import { recordCost, startCosts } from './costs'
import { DRAWING_SECTION, type Turn, artifactRefusal, freshTurn, nextTurn, pageRefusal, subagentTurn } from './drawing'
import { forgetFacts, reportFacts } from './facts'
import { cacheDir, home, loadConfig, todoAdded, todoItems } from './config'
import { refreshMail } from './mail'
import { CHANGES_SPEC, CHANGES_TOOL_FULL, HEALTH_SPEC, HEALTH_TOOL_FULL, READ_SPEC, READ_TOOL_FULL, SEARCH_SPEC, SEARCH_TOOL_FULL, changesArgs, find, healthArgs, readArgs, searchArgs } from './find'
import { refreshLinks, refreshViews, renderFooter } from './footer'
import { REPORT_SPEC, REPORT_TOOL_FULL, bindHandoff, recordRunbookOwner, reportStep, settleTurn } from './handoffs'
import { exportAppPane, herdrHere, hereSoon, isBackgroundJob, pageContext, setBackground } from './herdr'
import { refresh } from './inbox'
import { refreshMeetings } from './meetings'
import { refreshMonitor } from './monitor'
import { registerSettings, registerSettingsCommand } from './settings'
import { SHOW_SPEC, SHOW_TOOL_FULL, collectAnswers, commandsOf, isBlueprintFile, refreshSources, show } from './show'
import { clearRows, closeIdleBrowsers, notifyFinished, reportSide, reportUsage } from './sidebar'
import { checkUpdate, forget, heartbeat } from './upkeep'
import { branchOf, seedWork, trackWork } from './work'

const links = atom({ plugin: 'cockpit', key: 'links' } as const, null)
const sidePage = atom({ plugin: 'cockpit', key: 'sidePage' } as const, null)
const ticket = atom({ plugin: 'cockpit', key: 'ticket' } as const, null)
const usage = atom({ plugin: 'cockpit', key: 'usage' } as const, null)
const views = atom({ plugin: 'cockpit', key: 'views' } as const, [])
const work = atom({ plugin: 'cockpit', key: 'work' } as const, null)

// What this turn's prompt asked for and whether show ran since: a hand-made page or an artifact is the fallback.
let turn = freshTurn()
// The turn of each running subagent, by agent id, from its own brief.
const agentTurns = new Map<string, Turn>()
// The files this session published as artifacts: publishing one again updates it.
const publishedArtifacts = new Set<string>()

// The session's timers: a /clear starts a new session in the same process, and the old one's must not tick on beside it.
let timers: { cancel: () => void }[] = []

const agentTurn = (agentId?: string): Turn => (agentId && agentTurns.get(agentId)) || turn

const stopTimers = () => {
  for (const timer of timers) timer.cancel()
  timers = []
}

// How the session started: a /clear raises no session.start, so its work starts again from this once the new one loads.
let started: SessionStartInput | undefined
let cleared = false
// Whether /todo is cockpit's: a user's own /todo command or skill keeps the name, and theirs runs.
let ownsTodo = false

export const register: Register = on => {
  registerSettings(on)

  on('session.start', async ($, e, next) => {
    started = e
    await begin($, e)
    return next(e)
  })

  // The session a /clear starts is bound here, with no session.start of its own.
  on('session.load', async ($, e, next) => {
    const loaded = await next(e)
    if (cleared && loaded.id && started) {
      cleared = false
      await begin($, started).catch(() => undefined)
    }
    return loaded
  })
    .catch(($, e, next) => (next.called ? next(e) : { skip: 'cockpit could not follow the new session' }))

  // The to-do list is ~/.config/cockpit/todo.md, Markdown checkboxes the herdr to-do app also edits.
  on('command.run', { command: 'todo' }, async ($, e, next) => {
    if (!ownsTodo) return next(e)
    const path = `${await home($)}/.config/cockpit/todo.md`
    const body = await $.fs.read(path).catch(() => '# To-do\n\n')
    const text = e.args.trim()
    if (!text) {
      const open = todoItems(body).filter(l => l.startsWith('- [ ] ')).map(l => l.slice(6))
      return { text: open.length > 0 ? open.map(t => `• ${t}`).join('\n') : 'Nothing on the to-do list.' }
    }
    await $.fs.write(path, todoAdded(body, text))
    return { text: `Added to the to-do list: ${text}` }
  })

  // /runbook is the plugin's markdown command (commands/runbook.md), a prompt the engine runs itself.
  // This hook only records which session ran it, the one the runbook app hands steps to.
  on('command.run', { command: ['runbook', 'cockpit:runbook'] }, async ($, e, next) => {
    const target = e.args.trim() || (await read($, ticket)) || ''
    const here = await herdrHere($).catch(() => undefined)
    if (/^[A-Za-z]+-\d+$/.test(target) && here) await recordRunbookOwner($, target, here.pane)
    return next(e)
  })
    .catch(($, e, next) => next(e))

  on('tool.call', { tool: REPORT_TOOL_FULL }, async ($, e) => reportStep($, e as unknown as Record<string, unknown>))
  // It writes cockpit's own files and one runbook status cell, so it needs no permission prompt.
  on('tool.check', { tool: REPORT_TOOL_FULL }, async () => ({ decision: 'allow' }))
  on('tool.call', { tool: SHOW_TOOL_FULL }, async ($, e) => {
    if (e.agentId === undefined) turn.shown = true
    const answer = await show($, e as unknown as Record<string, unknown>, await herdrHere($), await $.session.cwd())
    await refreshViews($).catch(() => undefined)
    void reportSide($).catch(() => undefined)
    return answer
  })
  // It writes the view to cockpit's cache and splits a pane beside this session; a view that runs commands asks first.
  on('tool.check', { tool: SHOW_TOOL_FULL }, async ($, e) => {
    const commands = commandsOf((e.input ?? {}) as Record<string, unknown>)
    return commands.length > 0 ? { decision: 'ask', reason: `The pane will run, again and again: ${commands.join(' ; ')}` } : { decision: 'allow' }
  })

  // Results are drawn with show: opening a hand-made HTML page beside the session, or publishing a new artifact, is held back.
  on('tool.check', { tool: 'Bash' }, async ($, e, next) => {
    const reason = pageRefusal(String((e.input as { command?: unknown } | undefined)?.command ?? ''), agentTurn(e.agentId))
    return reason ? { decision: 'deny', reason } : next(e)
  })
  on('tool.check', { tool: 'Artifact' }, async ($, e, next) => {
    if ((await loadConfig($)).artifactGuard === false) return next(e)
    const reason = artifactRefusal((e.input ?? {}) as Record<string, unknown>, agentTurn(e.agentId), publishedArtifacts)
    return reason ? { decision: 'deny', reason } : next(e)
  })
  on('tool.call', { tool: 'Artifact' }, async ($, e, next) => {
    const done = await next(e)
    if ((e.action ?? 'publish') === 'publish' && !done.deny && !done.isError && e.file_path) publishedArtifacts.add(e.file_path)
    return done
  })
  on('agent.spawn', async ($, e, next) => {
    const started = await next(e)
    if (started.agentId) agentTurns.set(started.agentId, subagentTurn(turn, e.prompt))
    return started
  })
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    return { ...composed, sections: [...composed.sections.filter(s => s.id !== DRAWING_SECTION.id), DRAWING_SECTION] }
  })

  // A blueprint's .mmd file is cockpit's own, outside every repo: keeping the plan current asks nothing.
  on('tool.check', { tool: ['Write', 'Edit'] }, async ($, e, next) =>
    (await isBlueprintFile($, (e.input as { file_path?: unknown } | undefined)?.file_path)) ? { decision: 'allow' } : next(e))

  on('tool.call', { tool: SEARCH_TOOL_FULL }, async ($, e) => find($, e as unknown as Record<string, unknown>, searchArgs))
  on('tool.call', { tool: CHANGES_TOOL_FULL }, async ($, e) => find($, e as unknown as Record<string, unknown>, changesArgs))
  on('tool.call', { tool: READ_TOOL_FULL }, async ($, e) => find($, e as unknown as Record<string, unknown>, readArgs))
  on('tool.call', { tool: HEALTH_TOOL_FULL }, async ($, e) => find($, e as unknown as Record<string, unknown>, healthArgs))
  // Both only read what cockpit keeps, so they need no permission prompt.
  on('tool.check', { tool: [SEARCH_TOOL_FULL, CHANGES_TOOL_FULL, READ_TOOL_FULL, HEALTH_TOOL_FULL] }, async () => ({ decision: 'allow' }))

  on('tool.call', async ($, e, next) => {
    await trackWork($, e as unknown as Record<string, unknown>).catch(() => undefined)
    const done = activityOf(String(e.tool), e as unknown as Record<string, unknown>, (await read($, work))?.dir ?? '')
    if (done && e.agentId === undefined) void hereSoon($).then(here => logActivity($, here?.tab, done)).catch(() => undefined)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) void refreshLinks($).catch(() => undefined)
    if (e.agentId === undefined && e.reason === 'answer') void notifyFinished($, e.durationMs, e.answer).catch(() => undefined)
    if (e.agentId === undefined && e.reason === 'answer') void settleTurn($).catch(() => undefined)
    if (e.agentId === undefined && e.reason === 'answer') {
      const first = e.answer.split('\n').map(l => l.replace(/[*`#>_]/g, '').trim()).find(l => l.length > 0) ?? ''
      void hereSoon($).then(here => logActivity($, here?.tab, { kind: 'turn', text: first.slice(0, 200) })).catch(() => undefined)
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (!e.command) turn = nextTurn(turn, e)
    void refreshLinks($, e.text).catch(() => undefined)
    void hereSoon($).then(here => bindHandoff($, e.text, here?.pane, e.origin?.kind === 'plugin')).catch(() => undefined)
    const page = e.command || e.origin?.kind !== 'composer' ? [] : await pageContext($)
    return next(page.length > 0 ? { ...e, context: [...(e.context ?? []), ...page] } : e)
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e) => renderFooter($, e))

  on('session.measure', async ($, e, next) => {
    await reportUsage($, e).catch(() => undefined)
    await recordCost($, e.cost?.usd, await read($, ticket)).catch(() => undefined)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    stopTimers()
    cleared = e.reason === 'clear'
    await forget($).catch(() => undefined)
    // A /clear keeps the process: what the old conversation worked on must not follow the new one.
    if (e.reason === 'clear') {
      await update($, work, () => null)
      await update($, usage, () => null)
      await update($, ticket, () => null)
      await update($, links, () => null)
      await update($, views, () => [])
      await update($, sidePage, () => null)
      publishedArtifacts.clear()
    }
    const here = await herdrHere($).catch(() => undefined)
    if (here) void clearRows($, here.pane)
    await forgetFacts($, here?.pane).catch(() => undefined)
    return next(e)
  })
}

/** A session's work: its tools, commands and timers, from its start or from the load that follows a /clear. */
async function begin($: EngineInterface, e: SessionStartInput) {
  stopTimers()
  const every = (ms: number, fn: () => void) => void timers.push($.clock.every(ms, fn))
  await Promise.all([REPORT_SPEC, SHOW_SPEC, SEARCH_SPEC, CHANGES_SPEC, READ_SPEC, HEALTH_SPEC].map(spec => $.tool.register(spec).catch(() => undefined)))
  await exportAppPane($).catch(() => undefined)
  // A background session only needs the tools: the session at the prompt refreshes and reports for it.
  if (await setBackground($, e.isInteractive)) return
  const fetches = !isBackgroundJob()
  const fetch = (ms: number, fn: () => void) => fetches && every(ms, fn)
  await Promise.all([
    $.command
      .register({ name: 'todo', description: 'Add to the to-do list in the herdr to-do space; alone, list it', argumentHint: '[text]' })
      .then(() => void (ownsTodo = true), () => undefined),
    registerSettingsCommand($),
  ])
  // The session starts without waiting on these: the cost baseline and the checkout lookup run git and engine calls.
  void startCosts($).catch(() => undefined)
  const seeded = seedWork($, e.cwd).catch(() => undefined)
  fetch(60_000, () => void refreshMail($).catch(() => undefined))
  fetch(60_000, () => void refresh($, false).then(() => maybeBrief($)).catch(() => undefined))
  fetch(60_000, () => void refreshCi($).catch(() => undefined))
  fetch(60_000, () => void refreshMeetings($).catch(() => undefined))
  fetch(60_000, () => void refreshMonitor($).catch(() => undefined))
  if (fetches) void refreshMeetings($).catch(() => undefined)
  // A view hidden with q in its pane, or closed with herdr, turns its chip quiet within a few seconds.
  every(3_000, () => void refreshViews($).catch(() => undefined))
  every(10_000, () => void reportSide($).catch(() => undefined))
  every(60_000, () => void closeIdleBrowsers($).catch(() => undefined))
  // An answer given in a pane reaches the session as the person's next message.
  every(2_000, () => void $.session.id().then(id => collectAnswers($, id)).catch(() => undefined))
  // A chart or table with a Metabase or Datadog source refreshes while its pane is open.
  fetch(15_000, () => void $.session.id().then(id => refreshSources($, id)).catch(() => undefined))
  // Requests wait on this: a mail opened before it was read ahead loads as soon as a session takes it.
  fetch(1_000, () => void processRequests($, () => void refreshCi($, true).catch(() => undefined)))
  // An action anywhere (the inbox, the hub, a notification) touches refresh-request: what this session fetches follows
  // within seconds instead of at its next minute.
  let askedSeen = Date.now()
  fetch(3_000, () =>
    void cacheDir($)
      .then(dir => $.fs.stat(`${dir}/refresh-request`))
      .then(st => {
        if (st.mtimeMs <= askedSeen) return
        askedSeen = st.mtimeMs
        void refreshMail($, true).catch(() => undefined)
        void refresh($, true).catch(() => undefined)
      })
      .catch(() => undefined),
  )
  const beat = async () => {
    const current = await read($, work)
    const here = await hereSoon($)
    await heartbeat($, here, current ? { repo: current.repo, branch: await branchOf($, current) } : undefined)
    await reportFacts($, here).catch(() => undefined)
  }
  every(60_000, () => void beat().catch(() => undefined))
  void seeded.then(beat).catch(() => undefined)
  every(3600_000, () => void checkUpdate($).catch(() => undefined))
  void checkUpdate($).catch(() => undefined)
  if (fetches) {
    void seeded.then(() => refreshCi($)).catch(() => undefined)
    void seeded.then(() => refresh($, false)).catch(() => undefined)
  }
  $.ui.status(undefined)
  void seeded.then(() => refreshLinks($)).catch(() => undefined)
  void reportSide($).catch(() => undefined)
  // Draw the agent row now, not after the next turn. A resumed session has no
  // figure until its first response, so the window is estimated locally until then.
  void (async () => {
    await seeded
    const u = await $.session.usage()
    const percent = u.context.percent ?? (await $.session.usage({ breakdown: 'summary' })).context.breakdown?.percentage
    await reportUsage($, { ...u, context: { ...u.context, percent }, changed: [] })
  })().catch(() => undefined)
}
