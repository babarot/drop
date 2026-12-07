// Searching the page text index (ADR-026, src/lib/page-text.ts). A query is split into words; a
// page matches when it contains every word. trigram finds words of three characters or more, so
// shorter ones are looked for in the text with instr instead.
//
// Containment is tested with instr on lower(), never LIKE: D1 refuses a LIKE pattern longer than
// about 50 bytes (some 16 characters of Japanese), and instr takes the text literally, % and _
// included. lower() folds ASCII only, as LIKE does.

import { and, type SQL, sql } from 'drizzle-orm'
import type { Db } from '../backend/types'
import { pageText, type SiteRow, sites } from '../db/schema'

export interface SearchTerms {
  // Words of three characters or more, as one FTS5 query: each word quoted, with its own quotes
  // doubled, so that no input is read as an FTS5 operator (OR, NEAR, *, a closing quote)
  match: string | null
  // Shorter words
  shorts: string[]
  // The first shorter word, for cutting a snippet when there is no FTS5 query
  firstShort: string | null
}

// column contains s, ignoring ASCII case
export const contains = (column: unknown, s: string): SQL =>
  sql`instr(lower(${column}), lower(${s})) > 0`

// The most words of a query looked for in the pages' text. Each shorter word is one bound
// parameter, and D1 allows 100 per statement
export const SEARCH_MAX_WORDS = 16

export function searchTerms(q: string): SearchTerms {
  const words = q.trim().split(/\s+/).filter(Boolean).slice(0, SEARCH_MAX_WORDS)
  // Length in characters (code points), not UTF-16 units: a two-character word with a surrogate
  // pair is still too short for trigram
  const long = words.filter((w) => [...w].length >= 3)
  const short = words.filter((w) => [...w].length < 3)
  return {
    match: long.length > 0 ? long.map((w) => `"${w.replaceAll('"', '""')}"`).join(' ') : null,
    shorts: short,
    firstShort: short[0] ?? null,
  }
}

// The condition on page_text rows for the words
export function bodyMatches(terms: SearchTerms): SQL {
  const conds: SQL[] = []
  if (terms.match !== null) conds.push(sql`${pageText} MATCH ${terms.match}`)
  for (const word of terms.shorts) conds.push(contains(pageText.body, word))
  return conds.length > 0 ? sql.join(conds, sql` and `) : sql`0`
}

// For trigram, snippet() counts tokens of about one character each; 64 is its most
const SNIPPET_TOKENS = 64
const SNIPPET_AROUND = 40

// For the Sites on a page of results that did not match by title or Source name, where in their
// current pages the words were found. One query for the whole page of results
export async function findMatches(
  db: Db,
  q: string,
  rows: SiteRow[],
): Promise<Map<string, { path: string; snippet: string }>> {
  const needle = q.toLowerCase()
  const byBody = rows.filter(
    (r) => !r.title.toLowerCase().includes(needle) && !r.sourceName.toLowerCase().includes(needle),
  )
  const out = new Map<string, { path: string; snippet: string }>()
  if (byBody.length === 0) return out
  const terms = searchTerms(q)
  const snippet =
    terms.match !== null
      ? sql<string>`snippet(${pageText}, 3, '', '', '…', ${SNIPPET_TOKENS})`
      : sql<string>`substr(${pageText.body}, max(1, instr(lower(${pageText.body}), lower(${terms.firstShort})) - ${SNIPPET_AROUND}), ${SNIPPET_AROUND * 3})`
  const found = await db
    .select({ siteId: pageText.siteId, path: pageText.path, snippet })
    .from(pageText)
    .where(
      and(
        bodyMatches(terms),
        // The ids go in as one JSON string: a page of results can hold more Sites than D1 binds
        // per statement
        sql`(${pageText.siteId}, ${pageText.version}) IN (select ${sites.id}, ${sites.version} from ${sites} where ${sites.id} IN (select value from json_each(${JSON.stringify(byBody.map((r) => r.id))})))`,
      ),
    )
  for (const f of found) {
    if (out.has(f.siteId)) continue
    const text = f.snippet.replace(/\s+/g, ' ').trim()
    out.set(f.siteId, { path: f.path, snippet: text })
  }
  return out
}
