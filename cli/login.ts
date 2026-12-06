// drop auth login: the client half of the browser login (ADR-017). Wait on 127.0.0.1, send the admin
// to the approval page with the challenge of a fresh verifier, take the one-time code the browser
// brings back, and trade it with the verifier for a client token.

import { hostname } from 'node:os'
import { matchCode, type Scope, type TokenExchangeResponse } from '../shared/api'
import { createClient } from '../shared/client'

// How long to wait for the admin to approve
const WAIT_MS = 5 * 60 * 1000

const toHex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')

// 32 random bytes, base64url: 43 characters, as the exchange expects
function newVerifier(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

export const defaultClientName = () => `CLI on ${hostname()}`

const page = (title: string, text: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>drop</title><body style="font:15px system-ui;margin:20vh auto;max-width:360px"><h1 style="font-size:17px">${title}</h1><p>${text}</p>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      },
    },
  )

export interface LoginOptions {
  url: string
  name: string
  scopes: Scope[]
  // Opens the approval page (the browser; tests follow it themselves)
  open(url: string): void
  // Tells the user where to go and which code to expect
  say(line: string): void
}

export async function browserLogin(opts: LoginOptions): Promise<TokenExchangeResponse> {
  // Find out now that there is no drop at the URL, rather than after sending the browser to a page
  // that cannot load
  try {
    await fetch(new URL('/llms.txt', opts.url))
  } catch {
    throw new Error(
      `cannot reach ${opts.url}. Is drop running there? (drop serve, or pass --url for another drop)`,
    )
  }
  const verifier = newVerifier()
  const challenge = toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  const client = createClient({ baseUrl: opts.url })

  let settle: (r: { code: string } | { error: string }) => void = () => {}
  const result = new Promise<{ code: string } | { error: string }>((resolve) => {
    settle = resolve
  })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const u = new URL(req.url)
      if (u.pathname !== '/callback') return new Response('not found', { status: 404 })
      const code = u.searchParams.get('code')
      if (code) {
        settle({ code })
        return page('Approved', 'You can close this page and go back to the terminal.')
      }
      settle({ error: u.searchParams.get('error') ?? 'no code' })
      return page('Not approved', 'You can close this page.')
    },
  })

  const timer = setTimeout(() => settle({ error: 'timed out' }), WAIT_MS)
  try {
    const approve = new URL('/sites/authorize', opts.url)
    approve.search = new URLSearchParams({
      port: String(server.port),
      challenge,
      name: opts.name,
      scopes: opts.scopes.join(','),
    }).toString()
    opts.say(`Open this page to approve the login, if the browser did not open it:`)
    opts.say(`  ${approve}`)
    opts.say(`Approve only if the page shows this code: ${matchCode(challenge)}`)
    opts.open(approve.toString())

    const got = await result
    if ('error' in got) {
      throw new Error(got.error === 'access_denied' ? 'the login was denied' : got.error)
    }
    return await client.exchangeCode(got.code, verifier)
  } finally {
    clearTimeout(timer)
    // Not forced: the browser is still being sent the page that says it can be closed
    server.stop()
  }
}

// Open a URL in the user's browser. Failing to is not an error, since the URL is printed too, but
// the reason is told so the user knows to open it by hand
export function openInBrowser(url: string, warn: (line: string) => void): void {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = Bun.spawn([command, url], { stdout: 'ignore', stderr: 'pipe' })
    void child.exited.then(async (code) => {
      if (code === 0) return
      const why = (await new Response(child.stderr).text()).trim()
      warn(`could not open the browser (${command} exited ${code}${why ? `: ${why}` : ''})`)
    })
  } catch (e) {
    warn(`could not open the browser: ${e instanceof Error ? e.message : String(e)}`)
  }
}
