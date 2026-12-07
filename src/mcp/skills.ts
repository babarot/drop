// The skills the MCP server serves (ADR-024): guidance on how to do one kind of task with drop,
// read by clients that support skills (MCP revision 2026-07-28). They guide only. The tools, their
// results and the server's instructions stay enough on their own for a client that cannot read
// skills, so a rule that keeps drop safe or correct never lives only here.
//
// The files are built in. write-page's theme reference is docs/theming.md itself, the one source of
// the HTML conventions, also served as /llms.txt and drop://llms.txt.

import { memorySkillFiles, SkillCatalog } from '@modelcontextprotocol/server/ext/skills'
import themingGuide from '../../docs/theming.md'
import changeSite from './skills/change-site/SKILL.md'
import findSite from './skills/find-site/SKILL.md'
import readPage from './skills/read-page/SKILL.md'
import share from './skills/share/SKILL.md'
import tidyUp from './skills/tidy-up/SKILL.md'
import writePage from './skills/write-page/SKILL.md'

export const SKILL_FILES: Readonly<Record<string, string>> = {
  'change-site/SKILL.md': changeSite,
  'find-site/SKILL.md': findSite,
  'read-page/SKILL.md': readPage,
  'share/SKILL.md': share,
  'tidy-up/SKILL.md': tidyUp,
  'write-page/SKILL.md': writePage,
  'write-page/references/theme.md': themingGuide,
}

// How long a client may keep the skills before asking again. They change only with a deploy and
// are the same for everyone, so any cache may keep them
const SKILL_TTL_MS = 60 * 60 * 1000

export function buildSkillCatalog(
  files: Readonly<Record<string, string>> = SKILL_FILES,
  strict = false,
): Promise<SkillCatalog> {
  return SkillCatalog.load(memorySkillFiles({ ...files }), {
    cacheHint: { ttlMs: SKILL_TTL_MS, cacheScope: 'public' },
    strict,
  })
}

// The catalog is built once per isolate, on the first request (Workers allow no asynchronous work
// at global scope). A catalog that fails to build leaves the server without skills, never without
// its tools
export function cachedCatalog(
  build: () => Promise<SkillCatalog>,
): () => Promise<SkillCatalog | null> {
  let catalog: Promise<SkillCatalog | null> | undefined
  return () => {
    catalog ??= build().catch((e: unknown) => {
      console.error('MCP skills are not served:', e)
      return null
    })
    return catalog
  }
}

export const skillCatalog = cachedCatalog(() => buildSkillCatalog())
