import { useEffect, useState } from 'react'
import { SCOPES, type Scope } from '../../../shared/api'
import { client } from '../api'

// The approval page of a client's browser login (ADR-017). The client (drop auth login) waits on
// 127.0.0.1:port and opens /sites/authorize?port=&challenge=&name=&scopes=&match=. The admin checks
// that the name, the scopes and the match code are those their own terminal shows, then approves.
// The server builds the loopback address from the port, so a link from someone else cannot send
// the code anywhere but this machine

const SCOPE_TEXT: Record<Scope, string> = {
  read: 'read Sites, their files and versions, and Folders',
  write: 'create and change Sites, restore versions, create and rename Folders',
  publish: 'publish and unpublish Sites, and issue share links',
  delete: 'delete Sites and Folders',
}

interface Request {
  port: number
  challenge: string
  name: string
  scopes: Scope[]
  match: string
}

function readRequest(search: string): Request | null {
  const p = new URLSearchParams(search)
  const port = Number(p.get('port'))
  const challenge = p.get('challenge') ?? ''
  const name = (p.get('name') ?? '').trim()
  const asked = (p.get('scopes') ?? '').split(/[ ,]/)
  const scopes = SCOPES.filter((s) => asked.includes(s))
  const match = p.get('match') ?? ''
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null
  if (!/^[0-9a-f]{64}$/.test(challenge) || name === '' || scopes.length === 0) return null
  if (!/^[A-Z0-9-]{4,12}$/.test(match)) return null
  return { port, challenge, name, scopes, match }
}

export function AuthorizePage() {
  const [request] = useState(() => readRequest(location.search))
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'denied'>('idle')
  const [error, setError] = useState('')

  // Without a session, go to the login now (it comes back here) rather than after the admin presses
  // approve. The token list is for the browser session only, so it answers 401 without one
  useEffect(() => {
    if (request) client.listTokens().catch(() => {})
  }, [request])

  if (!request) {
    return (
      <main className="authorize">
        <h1>This login link is not valid</h1>
        <p>Run the login again from the client.</p>
      </main>
    )
  }

  const approve = async () => {
    setState('busy')
    setError('')
    try {
      const { redirect } = await client.approveLogin({
        challenge: request.challenge,
        port: request.port,
        name: request.name,
        scopes: request.scopes,
      })
      setState('done')
      location.assign(redirect)
    } catch (e) {
      setState('idle')
      setError(e instanceof Error ? e.message : 'failed to approve')
    }
  }

  // Tell the waiting client so it stops at once, instead of when its wait runs out
  const deny = () => {
    setState('denied')
    location.assign(`http://127.0.0.1:${request.port}/callback?error=access_denied`)
  }

  if (state === 'done' || state === 'denied') {
    return (
      <main className="authorize">
        <h1>{state === 'done' ? 'Approved' : 'Denied'}</h1>
        <p>You can close this page and go back to the terminal.</p>
      </main>
    )
  }

  return (
    <main className="authorize">
      <h1>Allow {request.name} to use drop?</h1>
      <p>
        Approve only if your terminal shows this code:{' '}
        <code className="match">{request.match}</code>
      </p>
      <p>It will be able to:</p>
      <ul>
        {request.scopes.map((s) => (
          <li key={s}>{SCOPE_TEXT[s]}</li>
        ))}
      </ul>
      <p className="authorize-note">You can revoke it later from the menu, under client tokens.</p>
      {error && <p className="authorize-error">{error}</p>}
      <div className="authorize-actions">
        <button type="button" className="btn" onClick={deny} disabled={state === 'busy'}>
          deny
        </button>
        <button type="button" className="btn primary" onClick={approve} disabled={state === 'busy'}>
          approve
        </button>
      </div>
    </main>
  )
}
