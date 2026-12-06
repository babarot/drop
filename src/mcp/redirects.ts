// Where authorization codes may be sent (ADR-022). A client metadata document is published by
// whoever controls its domain and can name any redirect URI, so the server keeps its own list.
//
// By default only loopback addresses: a code sent there reaches the owner's own machine even when
// someone else started the connection. claude.ai's callback is not allowed unless the deployer adds
// it: every claude.ai user presents the same client, so the consent page cannot tell the owner's
// connection from one an attacker started from their own account and got the owner to approve

function isLoopback(url: URL): boolean {
  const host = url.hostname
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    (host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host))
  )
}

// extra: the deployer's additions (MCP_REDIRECT_ALLOWLIST), comma separated, compared exactly
export function redirectAllowed(redirectUri: string, extra = ''): boolean {
  if (!URL.canParse(redirectUri)) return false
  const url = new URL(redirectUri)
  if (url.username || url.password || url.hash) return false
  if (isLoopback(url)) return true
  return extra
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(redirectUri)
}
