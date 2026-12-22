import type { EngineInterface } from 'claude-code'

import { cacheDir, isWindows, loadConfig } from './config'

type $ = EngineInterface

let platform: string | undefined

// Windows' FileProtocolHandler runs whatever it gets, programs included: only web links and cockpit's own pages reach it.
async function isOpenable($: $, target: string) {
  if (/^https?:\/\//i.test(target)) return true
  const pages = `${await cacheDir($)}/show/`
  return target.startsWith(pages) && /^[\w-]+\.html$/.test(target.slice(pages.length))
}

export async function openUrl($: $, url: string) {
  if (await isWindows($)) {
    if (!(await isOpenable($, url))) throw new Error(`not a web link or a cockpit page: ${url}`)
    // Not cmd /c start: cmd runs whatever follows an `&` in the URL.
    return $.process.run(['rundll32', 'url.dll,FileProtocolHandler', url])
  }
  platform ??= (await $.process.run(['uname'])).stdout.trim()
  return $.process.run([platform === 'Darwin' ? 'open' : 'xdg-open', url])
}

// A page beside the conversation, in terminal-browser right of this session's pane: an agent's browser views. browse.sh
// falls back to the default browser without terminal-browser. `size` is the share of the pane a new split takes.
export async function browse($: $, url: string, options: { size?: number; reload?: boolean } = {}) {
  // browse.sh falls back to xdg-open, which Windows lacks, and still exits 0.
  if (await isWindows($)) return openUrl($, url)
  const { herdrPluginRoot } = await loadConfig($)
  if (!herdrPluginRoot) return openUrl($, url)
  const flags = [...(options.size ? ['--size', String(options.size)] : []), ...(options.reload ? ['--reload'] : [])]
  return $.process.run(['sh', `${herdrPluginRoot}/browse.sh`, ...flags, url, await $.session.id()], { timeoutMs: 20_000 })
}
