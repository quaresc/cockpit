import { expect, test } from 'claude-code/testing'

import { artifactRefusal, freshTurn, nextTurn, openedPage, pageRefusal, subagentTurn } from '../hooks/drawing'
import { pageHtml } from '../hooks/page'
import { viewError } from '../hooks/show'

const S = '/tmp/scratchpad'

test('a hand-made HTML page opened beside the session is found, a dev server or a web page is not', async () => {
  expect(openedPage(`sh ~/.config/cockpit/herdr/browse.sh ${S}/signups.html; echo "exit=$?"`)).toBe(`${S}/signups.html`)
  expect(openedPage(`terminal-browser action --browser 45188-1 -- open "file://$S/signups-last-week.html"`)).toBe('file://$S/signups-last-week.html')
  expect(openedPage('sh ~/.config/cockpit/herdr/browse.sh localhost:3000')).toBe(undefined)
  expect(openedPage('sh ~/.config/cockpit/herdr/browse.sh https://example.com/docs/index.html')).toBe(undefined)
  expect(openedPage(`cat ${S}/signups.html | head`)).toBe(undefined)
})

test('the page waits for show, the person asking for one, or a stated reason', async () => {
  const command = `sh ~/.config/cockpit/herdr/browse.sh ${S}/signups.html`
  expect(pageRefusal(command, freshTurn('Show me the sign-ups last week in graphs'))).toContain('mcp__cockpit__show')
  expect(pageRefusal(command, { ...freshTurn('Show me the sign-ups'), shown: true })).toBe(undefined)
  expect(pageRefusal(command, freshTurn('Build me an HTML page of the sign-ups'))).toBe(undefined)
  expect(pageRefusal(`COCKPIT_SHOW_FALLBACK="a 3D globe" ${command}`, freshTurn('Show me the sign-ups'))).toBe(undefined)
})

test('an artifact is published only when asked for or after show', async () => {
  const turn = freshTurn('Show me the sign-ups last week in graphs')
  expect(artifactRefusal({ file_path: `${S}/signups.html` }, turn)).toContain('mcp__cockpit__show')
  expect(artifactRefusal({ action: 'list' }, turn)).toBe(undefined)
  expect(artifactRefusal({ file_path: `${S}/signups.html` }, freshTurn('Make it an artifact I can share with the team'))).toBe(undefined)
  expect(artifactRefusal({ file_path: `${S}/signups.html` }, { ...turn, shown: true })).toBe(undefined)
})

test('an update of an existing artifact goes through, a new one still waits for show', async () => {
  const turn = freshTurn('The numbers look right now')
  const page = `${S}/signups.html`
  expect(artifactRefusal({ file_path: page, url: 'https://claude.ai/artifact/abc123' }, turn)).toBe(undefined)
  expect(artifactRefusal({ file_path: page }, turn, new Set([page]))).toBe(undefined)
  expect(artifactRefusal({ file_path: `${S}/churn.html` }, turn, new Set([page]))).toContain('publish with its url')
})

test('a subagent whose brief asks for an artifact may publish one, any other still waits for show', async () => {
  const parent = freshTurn('Run the CI report')
  const input = { file_path: `${S}/report.html` }
  expect(artifactRefusal(input, subagentTurn(parent, 'Collect the numbers and publish the report artifact'))).toBe(undefined)
  expect(artifactRefusal(input, subagentTurn(parent, 'Collect the numbers and summarise them'))).toContain('mcp__cockpit__show')
})

test('a request written in French lets the page or the artifact through', async () => {
  const command = `sh ~/.config/cockpit/herdr/browse.sh ${S}/signups.html`
  const input = { file_path: `${S}/signups.html` }
  expect(artifactRefusal(input, freshTurn('Publie la page des inscriptions'))).toBe(undefined)
  expect(artifactRefusal(input, freshTurn('Fais-en un artefact pour Maya'))).toBe(undefined)
  expect(artifactRefusal(input, freshTurn('Fais-en un artéfact pour Maya'))).toBe(undefined)
  expect(artifactRefusal(input, freshTurn('Peux-tu la partager avec Sam ?'))).toBe(undefined)
  expect(artifactRefusal(input, freshTurn('Je veux une page à partager avec Sam'))).toBe(undefined)
  expect(artifactRefusal(input, freshTurn('Dessine-moi une page des inscriptions'))).toBe(undefined)
  expect(artifactRefusal(input, freshTurn('Fais-moi une page des inscriptions'))).toBe(undefined)
  expect(artifactRefusal(input, freshTurn('Montre-moi les inscriptions de la semaine'))).toContain('mcp__cockpit__show')
  expect(pageRefusal(command, freshTurn('Ouvre une page web des inscriptions'))).toBe(undefined)
  expect(pageRefusal(command, freshTurn('Montre-moi les inscriptions de la semaine'))).toContain('mcp__cockpit__show')
})

test('a notification keeps what the person asked for this turn, the next prompt they write starts over', async () => {
  const input = { file_path: `${S}/signups.html` }
  const asked = freshTurn('Publie la page des inscriptions')
  const refused = 'mcp__cockpit__show'
  expect(artifactRefusal(input, nextTurn(asked, { text: 'Background task finished', origin: { kind: 'task-notification' } }))).toBe(undefined)
  expect(artifactRefusal(input, nextTurn(asked, { text: 'Another session says hi', origin: { kind: 'peer' } }))).toBe(undefined)
  expect(artifactRefusal(input, nextTurn(freshTurn('Montre-moi'), { text: 'Background task finished', origin: { kind: 'task-notification' } }))).toContain(refused)
  expect(artifactRefusal(input, nextTurn(asked, { text: 'Montre-moi les inscriptions', origin: { kind: 'composer' } }))).toContain(refused)
  expect(artifactRefusal(input, nextTurn(asked, { text: 'Montre-moi les inscriptions', origin: { kind: 'bridge' } }))).toContain(refused)
  expect(artifactRefusal(input, nextTurn(asked, { text: 'Montre-moi les inscriptions', origin: { kind: 'slack-ping' } }))).toContain(refused)
  expect(artifactRefusal(input, nextTurn(asked, { text: 'Montre-moi les inscriptions' }))).toContain(refused)
  expect(artifactRefusal(input, nextTurn(freshTurn('Montre-moi'), { text: 'Publie-la', origin: { kind: 'composer' } }))).toBe(undefined)
})

test('an answer the person gives in a cockpit pane is their own prompt', async () => {
  const input = { file_path: `${S}/signups.html` }
  const drawn = { ...freshTurn('Montre-moi un choix entre A et B'), shown: true }
  expect(artifactRefusal(input, nextTurn(drawn, { text: 'In the choice pane I picked "A".', origin: { kind: 'plugin', name: 'cockpit' } }))).toContain('mcp__cockpit__show')
  expect(artifactRefusal(input, nextTurn(freshTurn(''), { text: 'In the diff pane I commented on a.ts:3: publie ce résumé comme artifact', origin: { kind: 'plugin', name: 'cockpit' } }))).toBe(undefined)
})

test('another session asking for an artifact is heard, without clearing what the person asked', async () => {
  const input = { file_path: `${S}/signups.html` }
  expect(artifactRefusal(input, nextTurn(freshTurn(), { text: 'Publie le rapport comme artifact partageable', origin: { kind: 'coordinator' } }))).toBe(undefined)
  expect(artifactRefusal(input, nextTurn(freshTurn(), { text: 'Rapport prêt', origin: { kind: 'coordinator' } }))).toContain('mcp__cockpit__show')
})

test('a prompt typed while the turn runs leaves that turn what the person asked of it', async () => {
  const input = { file_path: `${S}/signups.html` }
  const asked = freshTurn('Publie la page des inscriptions')
  expect(artifactRefusal(input, nextTurn(asked, { text: 'ajoute aussi la colonne langue', origin: { kind: 'composer' }, turnId: 't1' }))).toBe(undefined)
})

test('charts take their new kinds and options, figures their items', async () => {
  const columns = ['lang', 'confirmed', 'not confirmed']
  const rows = [['fr', 9332, 1359], ['en', 7758, 932]]
  const view = (block: Record<string, unknown>) => viewError({ pane: 'p', title: 'T', blocks: [block] })
  expect(view({ type: 'chart', kind: 'bar', horizontal: true, percent: true, columns, rows })).toBe(undefined)
  expect(view({ type: 'chart', kind: 'area', stacked: true, columns, rows })).toBe(undefined)
  expect(view({ type: 'chart', kind: 'donut', columns: ['method', 'n'], rows: [['google', 11683], ['linkedin', 4302]] })).toBe(undefined)
  expect(view({ type: 'chart', kind: 'pie', columns, rows })).toContain('"donut"')
  expect(view({ type: 'chart', kind: 'line', horizontal: true, columns, rows })).toContain('only bars')
  expect(view({ type: 'chart', kind: 'bar', stacked: 'yes', columns, rows })).toContain('true or false')
  expect(view({ type: 'stats', items: [{ label: 'Sign-ups', value: 21234, delta: '-0.8%', good: false, spark: [1, 2, 3] }] })).toBe(undefined)
  expect(view({ type: 'stats', items: [{ label: 'Sign-ups' }] })).toContain('a figure is {label, value}')
  expect(viewError({ pane: 'p', title: 'T', placement: 'browser', blocks: [{ type: 'stats', items: [{ label: 'a', value: 1 }] }] })).toBe(undefined)
})

test('the browser page draws figures and the new chart kinds', async () => {
  const blocks = [
    { type: 'stats', items: [{ label: 'Sign-ups', value: 21234, delta: '-0.8%', good: false }] },
    { type: 'chart', kind: 'donut', columns: ['m', 'n'], rows: [['google', 3], ['email', 1]] },
  ]
  const html = pageHtml({ title: 'Sign-ups', blocks, at: 0 }, blocks)
  expect(html).toContain("stats: b => el('div', { className: 'stats' }")
  expect(html).toContain("'doughnut'")
})
