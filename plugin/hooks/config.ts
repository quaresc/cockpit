import type { EngineInterface } from 'claude-code'

import type { CiCapability } from './ci'
import type { CalendarCapability } from './meetings'
import type { Capability } from './platform'
import type { TicketCapability } from './tickets'

type $ = EngineInterface

// A platform tool for one capability, its arguments with "{name}" placeholders, and the answer's fields to send back
// as they were (`keep`, for a tool that replaces a whole setup).
export type Recipe = { tool: string; args?: Record<string, unknown>; keep?: string[] }

// Where each value cockpit reads sits in the platform tools' answers, as dotted paths ("status.health"; "a|b" for
// the first that has one).
export type PlatformFields = Partial<Record<
  | 'apps' | 'appId' | 'appRepo' | 'appLink' | 'appTag' | 'appSha' | 'appKind'
  | 'deployments' | 'deployWorkflow' | 'deployNamespace' | 'deployTag' | 'deployBranch'
  | 'previews' | 'previewId' | 'previewExpires' | 'previewActive' | 'previewHealth' | 'previewApps'
  | 'appName' | 'appEnabled' | 'appBranch' | 'statusApps' | 'statusUrl' | 'createdId' | 'healthy'
  | 'appHealth' | 'appDeployedAt' | 'appBehind' | 'appService' | 'appDatadog'
  | 'deployId' | 'deployActor' | 'deployPhase' | 'deployStarted' | 'deployFinished',
  string
>> & { skipKinds?: string[] }

// The connector holding my tickets, mapped like the platform: a tool per capability, where each value sits in the answers,
// and how its status categories read as Linear's (`statusTypes`).
export type TicketFields = Partial<Record<
  | 'tickets' | 'id' | 'title' | 'url' | 'status' | 'statusType' | 'parentId' | 'project'
  | 'description' | 'attachments' | 'attachmentUrl' | 'pulls' | 'states' | 'stateId' | 'stateName' | 'stateType'
  | 'labels' | 'labelName' | 'priority' | 'assignee' | 'branch' | 'createdId' | 'createdUrl',
  string
>>

export type Tickets = {
  enabled: boolean
  // A Linear API key: the hub then fetches my tickets itself, fresh without a Claude session. Never shared beyond the file.
  token?: string
  // What the inbox and notifications call the tool: Linear, Jira…
  name: string
  server: string
  // Key prefixes a ticket mention may use, on top of my tickets' own.
  keys: string[]
  // A ticket's page ({id}); empty, it follows the URL of an assigned ticket.
  urlTemplate: string
  // For a tool whose issues are not named by one value (GitHub's owner, repo and number): how to read the parts out of
  // a ticket's URL, how to write its id from them, and how a team names them. The verbs then take {owner}, {repo} and
  // {number} too.
  idPattern?: string
  idTemplate?: string
  teamPattern?: string
  // The states a ticket can move to, for a tool with no `listStates` to ask (GitHub's open and closed).
  states?: { id: string; name: string; type: string }[]
  tools: Partial<Record<TicketCapability, Recipe>>
  fields: TicketFields
  statusTypes: Record<string, string>
}

// The CI behind my PRs: GitHub's checks when no connector is named, else a CI connector mapped like the platform.
export type CiFields = Partial<Record<
  | 'runs' | 'runId' | 'runRepo' | 'runBranch' | 'runTag' | 'runCreated' | 'runPhase' | 'runOutcome'
  | 'workflows' | 'workflowId' | 'workflowName' | 'workflowCreated' | 'workflowOutcome'
  | 'jobs' | 'jobId' | 'jobName' | 'jobPhase' | 'jobOutcome'
  | 'steps' | 'stepName' | 'stepOutcome' | 'stepExit' | 'tests' | 'testName',
  string
>>

export type Ci = {
  enabled: boolean
  // A CircleCI API token: the hub then fetches the runs itself, fresh without a Claude session. Never shared beyond the file.
  token?: string
  // What notifications and prompts call it: GitHub, CircleCI, GitLab…
  name: string
  // The CI connector; empty reads GitHub's checks through gh.
  server: string
  // The job or check that builds the image a preview runs; enables `preview` and `redeploy`.
  imageJob: string
  tools: Partial<Record<CiCapability, Recipe>>
  fields: CiFields
  // How the connector's outcomes read as cockpit's (succeeded, failed, canceled), and the phases that mean ended.
  outcomes: Record<string, string>
  endedPhases: string[]
}

// The calendar connector, mapped like the others; Google Calendar's mapping is the default.
export type CalendarFields = Partial<Record<
  | 'events' | 'nextPage' | 'id' | 'title' | 'start' | 'end' | 'url' | 'join' | 'location' | 'description' | 'series' | 'myResponse'
  | 'attendees' | 'attendeeSelf' | 'attendeeResponse' | 'attendeeResource' | 'attendeeName' | 'attachments' | 'attachmentTitle' | 'attachmentUrl',
  string
>>

export type Calendar = {
  enabled: boolean
  // The calendar's secret iCal address: the hub then reads the meetings itself, fresh without a Claude session. Never
  // shared beyond the file.
  ics?: string
  // My address, to read my answer to each invite from the iCal file; else the calendar's own id.
  email?: string | string[]
  name: string
  server: string
  // The calendars to read, by the server's ids ("primary", an address); none reads the server's default one.
  calendars?: string[]
  tools: Partial<Record<CalendarCapability, Recipe>>
  fields: CalendarFields
  // Events left out when a field holds one of these values (cancelled, free), and kept only when a field holds one of
  // those (regular meetings, not out of office or focus time); a missing field reads as "".
  skip: Record<string, string[]>
  only: Record<string, string[]>
  // How the connector's answers to an invite read as cockpit's: accepted, tentative, declined, needsAction.
  responses: Record<string, string>
}

// The mail connector, mapped like the others; Gmail's mapping is the default for a server named after it.
export type MailCapability = 'listInbox' | 'listUnread' | 'peek' | 'get' | 'archive' | 'markRead'
export type MailFields = Partial<
  Record<'messages' | 'id' | 'threadId' | 'from' | 'fromName' | 'subject' | 'snippet' | 'url' | 'date' | 'unread' | 'labels' | 'body' | 'html' | 'thread', string>
>
export type Mail = { enabled: boolean; name: string; server: string; tools: Partial<Record<MailCapability, Recipe>>; fields: MailFields; urlTemplate: string }

export type Platform = {
  enabled: boolean
  server: string
  // How a preview's id starts, to spot one named in a conversation.
  previewPrefix: string
  // The page following a preview's rollout ({preview}), and a deploy run's ({namespace}, {name}).
  previewDashboardUrl: string
  workflowUrl: string
  previewDefaults: Record<string, unknown>
  tools: Partial<Record<Capability, Recipe>>
  fields: PlatformFields
}

// ~/.config/cockpit/config.json, written by /cockpit:setup and shared with the herdr apps.
export type Config = {
  reposDir: string
  github: { enabled: boolean; org: string }
  tickets: Tickets
  ci: Ci
  // The connector whose tools deploy apps and run preview environments, mapped by /cockpit:setup.
  platform: Platform
  deployWatch: { enabled: boolean; afterMinutes: number; tools: string[] }
  recap: { enabled: boolean; awayMinutes: number }
  meetingBrief: { enabled: boolean; model: string; skip: string[]; tools: string[] }
  calendar: Calendar
  mail: Mail
  // Seconds between fetches, by source (github, tickets, ci, mail, calendar, platform, monitor); the hub reads it too.
  refresh?: Partial<Record<'github' | 'tickets' | 'ci' | 'mail' | 'calendar' | 'platform' | 'monitor', number>>
  // The links and documents under Claude Code's prompt: on by default, off in the Herdr app, whose status bar shows them
  // for every agent.
  footer?: { links?: boolean }
  // Where a Cmd-click on a terminal's web link opens (the app reads it), and whether a session's ticket and PR also come
  // from its branch; off, only what the conversation cites or creates counts.
  links: { open?: 'browser' | 'side'; fromBranch: boolean }
  // Connectors that show panes refresh from.
  metabase: { server: string }
  datadog: { server: string }
  // The monitor space: the environment it watches, the Datadog queries of a service ({service}, {env}), when a release
  // counts as moved (p95 up by both the ratio and the milliseconds), and whose releases notify (mine, all or none).
  // serviceReplace renames a platform's service to Datadog's, as literal substrings applied longest key first ({ "-": "_" }).
  // releaseDays is how many days back a release still shows and an app is still watched after its last deploy (1 by default).
  monitor: {
    env: string
    releaseDays: number
    serviceReplace: Record<string, string>
    queries: { errors: string; hits: string; p95: string }
    moved: { errorPoints: number; p95Ratio: number; p95Ms: number; minHits: number }
    notify: 'mine' | 'all' | 'none'
  }
  brief: { enabled: boolean; at: string; weekends: boolean }
  notifications: boolean
  // Where an agent runs its E2E tests of a front change: terminal-browser beside it, or Claude in Chrome.
  e2eBrowser: 'terminal-browser' | 'chrome'
  // The browser beside an agent: terminal-browser in a pane, or cockpit's Chromium window docked in the Herdr app (macOS).
  sideBrowser: 'terminal-browser' | 'chromium'
  // Whether a new claude.ai artifact waits for show to be tried, or for the person to ask for one; off lets every publish through.
  artifactGuard: boolean
  // A browser beside an agent whose space stayed out of view this long closes, to stop it drawing; 0 keeps it.
  browserIdleMinutes: number
  herdrPluginRoot: string
  // The pinned herdr spaces, in order, and the extra tools a runbook's background refresh may use.
  spaces: (string | PinnedSpace)[]
  runbookTools: string[]
  // Whether the inbox starts work on a branch checked out nowhere in a new herdr worktree, rather than in the main checkout.
  worktrees: boolean
  // How tight the space apps lay out their rows: compact puts a row's buttons on the row itself.
  density: 'comfortable' | 'compact'
  // The keys the Herdr app binds and how it writes them: a Mac's ⌘⇧P or a PC's Ctrl+⇧+P; auto follows the platform.
  keyboard: 'auto' | 'mac' | 'pc'
}

// A pinned space of your own: where it opens, its sidebar glyph, and the herdr key /cockpit:setup binds to it.
export type PinnedSpace = { name: string; cwd?: string; icon?: string; key?: string }

// The Linear connector's mapping, the default for a config that names no other.
export const LINEAR: Tickets = {
  enabled: false,
  name: 'Linear',
  server: 'claude.ai Linear',
  keys: [],
  urlTemplate: '',
  tools: {
    listMine: { tool: 'list_issues', args: { assignee: 'me', limit: 100, fields: ['id', 'title', 'url', 'status', 'statusType', 'parentId', 'project'] } },
    get: { tool: 'get_issue', args: { id: '{ticket}', fields: ['id', 'title', 'url', 'description', 'attachments'] } },
    comments: { tool: 'list_comments', args: { issueId: '{ticket}' } },
    listStates: { tool: 'list_issue_statuses', args: { team: '{team}' } },
    setState: { tool: 'save_issue', args: { id: '{ticket}', state: '{state}' } },
    assign: { tool: 'save_issue', args: { id: '{ticket}', assignee: '{assignee}' } },
    create: { tool: 'save_issue', args: { team: '{team}', title: '{title}', description: '{description}', assignee: 'me' } },
    details: { tool: 'get_issue', args: { id: '{ticket}', fields: ['id', 'title', 'url', 'description', 'labels', 'priority', 'assignee', 'status', 'statusType', 'gitBranchName'] } },
  },
  fields: {
    tickets: 'issues', id: 'id', title: 'title', url: 'url', status: 'status', statusType: 'statusType', parentId: 'parentId', project: 'project',
    description: 'description', attachments: 'attachments', attachmentUrl: 'url', states: '', stateId: 'id', stateName: 'name', stateType: 'type',
    labels: 'labels', labelName: 'name', priority: 'priority.name|priority', assignee: 'assignee.name|assignee', branch: 'gitBranchName',
    createdId: 'id|identifier', createdUrl: 'url',
  },
  statusTypes: {},
}

// What cockpit reads through claude.ai's Linear connector, whose tools have names and arguments of their own. Its writes
// take ids cockpit does not keep, so none is mapped.
export const LINEAR_CONNECTOR: Pick<Tickets, 'tools' | 'fields'> = {
  tools: {
    listMine: {
      tool: 'ListIssues',
      args: {
        view: { type: 'All' },
        filter: { assignee: { $is: 'current' }, statusType: { $is: ['started', 'unstarted', 'triage', 'backlog'] } },
        orderBy: 'updatedAt',
        limit: 50,
        select: { identifier: true, title: true, url: true, status: true, statusType: true, parentIssue: true, project: true },
      },
    },
    get: {
      tool: 'RetrieveEntities',
      args: { entities: [{ type: 'Issue', id: '{ticket}' }], selectByType: { Issue: { identifier: true, title: true, url: true, description: true, attachments: true, pullRequests: { select: { url: true } } } } },
    },
  },
  fields: {
    tickets: 'issues', id: 'identifier|entities.0.identifier', title: 'title|entities.0.title', url: 'url|entities.0.url', status: 'status',
    statusType: 'statusType', parentId: 'parentIssue.identifier', project: 'project.name', description: 'entities.0.description',
    attachments: 'entities.0.attachments', attachmentUrl: 'url', pulls: 'entities.0.pullRequests',
  },
}

// The GitHub Issues connector's mapping. An issue is owner, repo and number, which idPattern and idTemplate carry
// through cockpit's one id as owner/repo#number.
const GITHUB_ISSUES: Tickets = {
  enabled: false,
  name: 'GitHub Issues',
  server: 'github',
  keys: [],
  urlTemplate: '',
  idPattern: 'github.com/{owner}/{repo}/issues/{number}',
  idTemplate: '{owner}/{repo}#{number}',
  teamPattern: '{owner}/{repo}',
  states: [
    { id: 'open', name: 'Open', type: 'unstarted' },
    { id: 'closed', name: 'Closed', type: 'completed' },
  ],
  tools: {
    listMine: { tool: 'search_issues', args: { query: 'is:issue is:open assignee:@me', perPage: 100, fields: ['number', 'title', 'html_url', 'state', 'repository_url'] } },
    get: { tool: 'issue_read', args: { method: 'get', owner: '{owner}', repo: '{repo}', issue_number: '{number}' } },
    comments: { tool: 'issue_read', args: { method: 'get_comments', owner: '{owner}', repo: '{repo}', issue_number: '{number}' } },
    setState: { tool: 'issue_write', args: { method: 'update', owner: '{owner}', repo: '{repo}', issue_number: '{number}', state: '{state}' } },
    assign: { tool: 'issue_write', args: { method: 'update', owner: '{owner}', repo: '{repo}', issue_number: '{number}', assignees: ['{assignee}'] } },
    create: { tool: 'issue_write', args: { method: 'create', owner: '{owner}', repo: '{repo}', title: '{title}', body: '{description}' } },
  },
  fields: {
    tickets: 'items', id: '', title: 'title', url: 'html_url', status: 'state', statusType: 'state', description: 'body', states: '',
    stateId: 'id', stateName: 'name', stateType: 'type', labels: 'labels', labelName: 'name', assignee: 'assignees.0.login',
    createdId: 'id', createdUrl: 'url',
  },
  statusTypes: { open: 'unstarted', closed: 'completed' },
}

// The CircleCI connector's mapping, for a config from before CI connectors were mapped.
const CIRCLECI: Ci = {
  enabled: true,
  name: 'CircleCI',
  server: 'circleci',
  imageJob: '',
  tools: {
    listRuns: { tool: 'list_runs', args: { mine: true, limit: 30 } },
    listWorkflows: { tool: 'list_run_workflows', args: { run: '{run}' } },
    listJobs: { tool: 'list_workflow_jobs', args: { workflow: '{workflow}' } },
    getJob: { tool: 'get_job', args: { job: '{job}' } },
    listTests: { tool: 'list_job_tests', args: { job: '{job}', limit: 3 } },
    logs: { tool: 'get_job_logs', args: { job: '{job}' } },
    rerun: { tool: 'rerun_workflow', args: { workflow: '{workflow}', from_failed: true } },
  },
  fields: {
    runs: 'runs', runId: 'id', runRepo: 'references.event.attributes.vcs.origin_repository_url', runBranch: 'references.event.attributes.vcs.branch',
    runTag: 'references.event.attributes.vcs.tag', runCreated: 'attributes.created_at', runPhase: 'attributes.phase', runOutcome: 'attributes.current_outcome',
    workflows: 'workflows', workflowId: 'id', workflowName: 'attributes.name', workflowCreated: 'attributes.created_at', workflowOutcome: 'attributes.outcome',
    jobs: 'jobs', jobId: 'id', jobName: 'attributes.name', jobPhase: 'attributes.phase', jobOutcome: 'attributes.outcome',
    steps: 'attributes.parallel_executions[].steps', stepName: 'name', stepOutcome: 'outcome', stepExit: 'exit_code', tests: 'tests', testName: 'name|classname',
  },
  outcomes: {},
  endedPhases: ['ended'],
}

// The Google Calendar connector's mapping, the default for a config that names no other.
const GOOGLE_CALENDAR: Calendar = {
  enabled: false,
  name: 'Google Calendar',
  server: 'claude.ai Google Calendar',
  tools: {
    listEvents: { tool: 'list_events', args: { calendarId: '{calendar}', orderBy: 'startTime', pageSize: 12, pageToken: '{pageToken}' } },
    getEvent: { tool: 'get_event', args: { calendarId: '{calendar}', eventId: '{event}' } },
  },
  fields: {
    events: 'events', nextPage: 'nextPageToken', id: 'id', title: 'summary', start: 'start.dateTime', end: 'end.dateTime', url: 'htmlLink',
    join: 'conferenceUrl|hangoutLink', location: 'location', description: 'description', series: 'recurringEventId',
    attendees: 'attendees', attendeeSelf: 'self', attendeeResponse: 'responseStatus', attendeeResource: 'resource', attendeeName: 'displayName|email',
    attachments: 'attachments', attachmentTitle: 'title', attachmentUrl: 'fileUrl',
  },
  skip: { status: ['cancelled'], transparency: ['transparent'] },
  only: { eventType: ['', 'DEFAULT'] },
  responses: {},
}

// Claude's Gmail connector: inbox threads but promotions and social, one message each, read whole with their HTML;
// archive and read drop labels. The summary view carries no labels nor dates, so a thread is unread when the unread
// search lists it, and the newest threads get their dates from a metadata peek.
const GMAIL: Mail = {
  enabled: true,
  name: 'Gmail',
  server: 'claude.ai Gmail',
  tools: {
    listInbox: { tool: 'search_threads', args: { query: 'in:inbox -category:promotions -category:social', pageSize: 50, view: 'THREAD_VIEW_SUMMARY' } },
    listUnread: { tool: 'search_threads', args: { query: 'in:inbox is:unread -category:promotions -category:social', pageSize: 50, view: 'THREAD_VIEW_SUMMARY' } },
    peek: { tool: 'get_thread', args: { threadId: '{thread}', messageFormat: 'METADATA_ONLY' } },
    get: { tool: 'get_thread', args: { threadId: '{thread}', messageFormat: 'FULL_CONTENT' } },
    archive: { tool: 'unlabel_thread', args: { threadId: '{thread}', labelIds: ['INBOX'] } },
    markRead: { tool: 'unlabel_thread', args: { threadId: '{thread}', labelIds: ['UNREAD'] } },
  },
  fields: {
    messages: 'threads[].messages', id: 'threadId|thread_id', threadId: 'threadId|thread_id', from: 'sender',
    fromName: 'addressDisplayNames.0.displayName|address_display_names.0.display_name', subject: 'subject', snippet: 'snippet', url: 'viewUrl|view_url',
    date: 'date', unread: 'labelIds|label_ids', labels: 'labelIds|label_ids', thread: 'messages', body: 'plaintextBody|plaintext_body',
    html: 'htmlBody|html_body',
  },
  urlTemplate: '',
}

const DEFAULTS: Config = {
  reposDir: '~',
  github: { enabled: true, org: '' },
  tickets: LINEAR,
  ci: { enabled: true, name: 'GitHub', server: '', imageJob: '', tools: {}, fields: {}, outcomes: {}, endedPhases: [] },
  platform: { enabled: false, server: '', previewPrefix: '', previewDashboardUrl: '', workflowUrl: '', previewDefaults: {}, tools: {}, fields: {} },
  deployWatch: { enabled: false, afterMinutes: 30, tools: [] },
  recap: { enabled: true, awayMinutes: 10 },
  meetingBrief: { enabled: true, model: 'sonnet', skip: ['lunch', 'focus', 'break', 'wday', 'out of office'], tools: [] },
  calendar: GOOGLE_CALENDAR,
  mail: { enabled: false, name: 'Mail', server: '', tools: {}, fields: {}, urlTemplate: '' },
  metabase: { server: 'metabase' },
  datadog: { server: 'claude.ai Datadog' },
  links: { fromBranch: false },
  monitor: {
    env: 'production',
    releaseDays: 1,
    serviceReplace: {},
    queries: {
      errors: 'sum:trace.http.server.request.errors{service:{service},env:{env}}.as_count()',
      hits: 'sum:trace.http.server.request.hits{service:{service},env:{env}}.as_count()',
      p95: 'p95:trace.http.server.request{service:{service},env:{env}}',
    },
    moved: { errorPoints: 0.5, p95Ratio: 1.5, p95Ms: 100, minHits: 50 },
    notify: 'mine',
  },
  brief: { enabled: true, at: '08:30', weekends: false },
  notifications: true,
  e2eBrowser: 'terminal-browser',
  sideBrowser: 'terminal-browser',
  artifactGuard: true,
  browserIdleMinutes: 60,
  herdrPluginRoot: '',
  spaces: ['inbox', 'terminal', 'actions', 'to-do', 'runbook', 'meetings'],
  runbookTools: [],
  worktrees: false,
  density: 'comfortable',
  keyboard: 'auto',
}

let cached: { at: number; config: Config } | undefined

// After a write, the next read takes the file again instead of the 30 s copy.
export function forgetConfig() {
  cached = undefined
}

// The home folder with forward slashes: HOME, else Windows' USERPROFILE or HOMEDRIVE+HOMEPATH. Throws without one, so nothing writes below `/`.
export async function home($: Pick<$, 'env'>) {
  const drive = await $.env.get('HOMEDRIVE')
  const path = await $.env.get('HOMEPATH')
  const found = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || (drive && path ? `${drive}${path}` : '')
  if (!found) throw new Error('no home folder: HOME and USERPROFILE are not set')
  const forward = found.replace(/\\/g, '/')
  return /^(?:[A-Za-z]:)?\/$/.test(forward) ? forward : forward.replace(/\/+$/, '')
}

export async function cacheDir($: $) {
  return `${await home($)}/.cache/cockpit`
}

// The Claude Code config folder this session runs on: CLAUDE_CONFIG_DIR, else ~/.claude, with no trailing slash.
export async function claudeDir($: Pick<$, 'env'>) {
  const set = ((await $.env.get('CLAUDE_CONFIG_DIR')) ?? '').trim()
  const dir = set || `${await home($)}/.claude`
  return dir.length > 1 ? dir.replace(/\/+$/, '') : dir
}

// Where a config folder's status line goes under the cache's limits/: the folder's path, every other character a dash.
export const limitsFile = (dir: string) => `limits/${dir.replace(/[^A-Za-z0-9]/g, '-')}.json`

// The cockpit command: a Windows build (cockpit.exe) that `cockpit app install` noted in the Herdr app's home, else the
// herdr plugin's cockpit.sh through its link, else any binary noted there, else the copy of the herdr folder the Claude
// plugin's marketplace holds.
export async function cockpitCommand($: $): Promise<string[] | undefined> {
  const dir = await home($)
  const exists = (path: string) => $.fs.stat(path).then(() => true, () => false)
  const appHome = (await $.env.get('HERDR_APP_HOME')) || `${dir}/.config/herdr-app`
  const bin = (JSON.parse(await $.fs.read(`${appHome}/cockpit.json`).catch(() => '{}')) as { bin?: string }).bin
  const binExists = bin ? await exists(bin) : false
  if (bin && binExists && /\.exe$/i.test(bin)) return [bin]
  const linked = `${dir}/.config/cockpit/herdr/cockpit.sh`
  if (await exists(linked)) return ['sh', linked]
  if (bin && binExists) return [bin]
  const shipped = `${dir}/.claude/plugins/marketplaces/cockpit/herdr/cockpit.sh`
  return (await exists(shipped)) ? ['sh', shipped] : undefined
}

// Read at most every 30 s, so a setup change reaches running sessions without a restart.
export async function loadConfig($: $): Promise<Config> {
  if (cached && Date.now() - cached.at < 30_000) return cached.config
  let raw: Partial<Config> & {
    linear?: { enabled?: boolean; server?: string; teams?: string[] }
    circleci?: { enabled?: boolean; server?: string; imageJob?: string }
    checksBrowser?: 'terminal' | 'chrome'
  } = {}
  try {
    raw = JSON.parse(await $.fs.read(`${await home($)}/.config/cockpit/config.json`)) as typeof raw
  } catch {
    // Not set up yet: defaults only.
  }
  // A config from before ticket connectors were mapped has a `linear` block: Linear's mapping with its values.
  if (!raw.tickets && raw.linear) raw.tickets = { ...LINEAR, enabled: raw.linear.enabled ?? false, server: raw.linear.server ?? LINEAR.server, keys: raw.linear.teams ?? [] }
  // Likewise a `circleci` block: CircleCI's mapping when it is on, else GitHub's checks.
  if (!raw.ci && raw.circleci) {
    const { enabled, server, imageJob = '' } = raw.circleci
    raw.ci = enabled ? { ...CIRCLECI, server: server ?? CIRCLECI.server, imageJob } : { ...DEFAULTS.ci, imageJob }
  }
  // The E2E browser setting's earlier name.
  if (!raw.e2eBrowser && raw.checksBrowser) raw.e2eBrowser = raw.checksBrowser === 'chrome' ? 'chrome' : 'terminal-browser'
  // A CircleCI connector named without a mapping gets CircleCI's.
  if (raw.ci?.server && !raw.ci.tools && /circleci/i.test(raw.ci.server)) raw.ci = { ...CIRCLECI, ...raw.ci }
  // Likewise a GitHub Issues connector named without a mapping gets GitHub's.
  if (raw.tickets?.server && !raw.tickets.tools && /github/i.test(`${raw.tickets.name ?? ''} ${raw.tickets.server}`)) raw.tickets = { ...GITHUB_ISSUES, ...raw.tickets }
  // Likewise a Gmail connector named without a mapping gets Gmail's.
  if (raw.mail?.server && !raw.mail.tools && /gmail/i.test(raw.mail.server)) raw.mail = { ...GMAIL, ...raw.mail }
  const config: Config = {
    ...DEFAULTS,
    ...raw,
    github: { ...DEFAULTS.github, ...raw.github },
    tickets: { ...DEFAULTS.tickets, ...raw.tickets },
    ci: { ...DEFAULTS.ci, ...raw.ci },
    platform: { ...DEFAULTS.platform, ...raw.platform },
    calendar: { ...DEFAULTS.calendar, ...raw.calendar },
    mail: { ...DEFAULTS.mail, ...raw.mail },
    metabase: { ...DEFAULTS.metabase, ...raw.metabase },
    datadog: { ...DEFAULTS.datadog, ...raw.datadog },
    links: { ...DEFAULTS.links, ...raw.links },
    monitor: {
      ...DEFAULTS.monitor,
      ...raw.monitor,
      serviceReplace: { ...DEFAULTS.monitor.serviceReplace, ...raw.monitor?.serviceReplace },
      queries: { ...DEFAULTS.monitor.queries, ...raw.monitor?.queries },
      moved: { ...DEFAULTS.monitor.moved, ...raw.monitor?.moved },
    },
    brief: { ...DEFAULTS.brief, ...raw.brief },
    deployWatch: { ...DEFAULTS.deployWatch, ...raw.deployWatch },
    recap: { ...DEFAULTS.recap, ...raw.recap },
    meetingBrief: { ...DEFAULTS.meetingBrief, ...raw.meetingBrief },
  }
  const dir = await home($)
  const expand = (path: string) => path.replace(/^~(?=\/|$)/, dir).replace(/\/$/, '')
  config.reposDir = expand(config.reposDir)
  config.herdrPluginRoot = expand(config.herdrPluginRoot) || (await herdrPluginRoot($))
  cached = { at: Date.now(), config }
  await shareConfig($, config).catch(() => undefined)
  return config
}

let shared = ''

// The config as the mod reads it, defaults and older formats resolved, for the herdr apps and scripts to read as is.
async function shareConfig($: $, config: Config) {
  // Tokens and the servers' secrets stay in the config file: the hub reads them there.
  const body = JSON.stringify(
    { ...config, tickets: { ...config.tickets, token: undefined }, ci: { ...config.ci, token: undefined }, calendar: { ...config.calendar, ics: undefined }, servers: undefined },
    null,
    2,
  )
  if (body === shared) return
  await writeAtomic($, `${await cacheDir($)}/config.json`, body)
  shared = body
}

// Where herdr keeps the cockpit herdr plugin, as its plugin registry says.
async function herdrPluginRoot($: $) {
  try {
    const plugins = JSON.parse(await $.fs.read(`${await home($)}/.config/herdr/plugins.json`)) as { plugin_id: string; plugin_root: string }[]
    const root = plugins.find(p => p.plugin_id === 'cockpit')?.plugin_root
    if (root) return root
  } catch {
    // No herdr: the Herdr app alone.
  }
  // Without the herdr plugin, its scripts come from the Claude plugin's marketplace, which holds the whole repo.
  const shipped = `${await home($)}/.claude/plugins/marketplaces/cockpit/herdr`
  return (await $.fs.stat(`${shipped}/cockpit.sh`).then(() => true, () => false)) ? shipped : ''
}

// Fills `{name}` placeholders of a URL template; an empty template gives no URL.
export function fill(template: string, values: Record<string, string>) {
  return template ? template.replace(/\{(\w+)\}/g, (_, key: string) => encodeURIComponent(values[key] ?? '')) : undefined
}

// The item lines of the to-do file, read without a CRLF file's `\r` (Notepad, a Windows checkout).
export const todoItems = (body: string) => body.split(/\r?\n/).filter(l => /^- \[( |x)\] /.test(l))

// The to-do file with a new open item on top, in the file's own line ending.
export const todoAdded = (body: string, text: string) =>
  ['# To-do', '', `- [ ] ${text}`, ...todoItems(body), ''].join(body.includes('\r\n') ? '\r\n' : '\n')

// Whether the session runs on Windows, where Unix tools such as sh may not be on PATH.
export async function isWindows($: Pick<$, 'env'>) {
  return (await $.env.get('OS')) === 'Windows_NT'
}

/** What writing a file whole takes of the engine: `$` itself, or a test's stand-in. */
export type Writer = { env: Pick<$['env'], 'get'>; fs: Pick<$['fs'], 'write' | 'remove' | 'rename'>; process: Pick<$['process'], 'run'> }

// Removes files, one already gone included. Windows has no rm, so there the engine removes them.
export async function removeFiles($: Omit<Writer, 'fs'> & { fs: Pick<$['fs'], 'remove'> }, ...paths: string[]) {
  if (!(await isWindows($))) return void (await $.process.run(['rm', '-f', ...paths]))
  for (const path of paths) {
    try {
      await $.fs.remove(path)
    } catch {
      // Already gone, or a Claude Code whose engine removes no file.
    }
  }
}

// Moves a file over another in one step and says whether it did: of two sessions moving the same file, one does.
export async function moveFile($: Omit<Writer, 'fs'> & { fs: Pick<$['fs'], 'rename'> }, from: string, to: string) {
  try {
    if (!(await isWindows($))) return (await $.process.run(['mv', '-f', from, to])).exitCode === 0
    await $.fs.rename(from, to)
    return true
  } catch {
    return false
  }
}

// A file other sessions or the herdr apps read, written beside it then moved in place, so none reads half of it; when
// the move fails, the old file stays and the temporary one goes.
export async function writeAtomic($: Writer, path: string, body: string) {
  const tmp = `${path}.${Math.random().toString(36).slice(2)}.tmp`
  await $.fs.write(tmp, body)
  if (await moveFile($, tmp, path)) return
  await removeFiles($, tmp).catch(() => undefined)
  throw new Error(`could not write ${path}`)
}
