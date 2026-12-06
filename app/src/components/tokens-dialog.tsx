import { useCallback, useEffect, useState } from 'react'
import type { TokenMeta } from '../../../shared/api'
import { client } from '../api'
import { useScrollLock } from '../scroll-lock'

// The client tokens (ADR-017): which clients can reach drop, with what scopes, and when each was
// last used. Revoking one cuts that client off at once; the others keep working
interface Props {
  onClose: () => void
}

const day = (iso: string) => new Date(iso).toLocaleDateString()

export function TokensDialog({ onClose }: Props) {
  useScrollLock()
  const [tokens, setTokens] = useState<TokenMeta[] | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    client
      .listTokens()
      .then((r) => setTokens(r.tokens))
      .catch((e) => setError(e instanceof Error ? e.message : 'failed to load tokens'))
  }, [])

  useEffect(load, [load])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onClose])

  const revoke = async (t: TokenMeta) => {
    if (!confirm(`Revoke "${t.name}"? The client will have to log in again.`)) return
    try {
      await client.deleteToken(t.id)
      load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'failed to revoke')
    }
  }

  return (
    <div className="overlay">
      <div className="dialog" role="dialog" aria-modal="true">
        <h2>Client tokens</h2>
        <p className="dialog-note">
          Each client (the CLI on a machine, an MCP server) has its own token. A client gets one by
          running drop auth login and approving it here in the browser.
        </p>
        {error && <p className="dialog-note token-error">{error}</p>}
        {tokens?.length === 0 && <p className="dialog-note">No client has a token.</p>}
        {tokens?.map((t) => (
          <div key={t.id} className="choice token-row">
            <span className="choice-title">{t.name}</span>
            <span className="choice-meta">
              {t.scopes.join(', ')} · created {day(t.createdAt)} ·{' '}
              {t.lastUsedAt ? `last used ${day(t.lastUsedAt)}` : 'never used'}
            </span>
            <button type="button" className="btn danger token-revoke" onClick={() => revoke(t)}>
              revoke
            </button>
          </div>
        ))}
        <button type="button" className="btn dialog-cancel" onClick={onClose}>
          close
        </button>
      </div>
    </div>
  )
}
