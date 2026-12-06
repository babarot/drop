# ADR-015: Old URLs are not redirected

## Status

Accepted

## Context

URLs that drop once served were kept alive as redirects to their current form: the admin app's
`/pages` paths, and a Site's `/p/:id/raw` and `/p/:id/:filename` from before the file tree
(ADR-004). They existed only so that old bookmarks and links kept working.

The only person holding such links is the admin, and drop is being moved to a new instance. Each
redirect was a route to keep in mind when changing delivery and the admin app, and the
`/p/:id/:filename` form took a whole segment of the Site's namespace.

## Decision

- drop serves only its current URLs. A URL from an earlier layout answers 404, the same 404 for an
  existing Site and a missing one
  ([test/delivery.test.ts](../../test/delivery.test.ts) checks it). This replaces, in ADR-004's
  "Delivery routes, with the token in the path", the sentence "The old routes (`/p/:id/raw`,
  `/p/:id/:filename`) remain as redirects to the new routes".
- When a URL changes from now on, the old one is not kept as a redirect unless a decision says so.

## Consequences

- Links to a Site in its old form stop working; they have to be shared again.
- A route that answers for paths a Site does not have must still give the same 404 whether or not
  the Site exists.
