// HTML as Markdown-like text: the headings, paragraphs, lists, tables, links and code of a page,
// without its styles and scripts, so a document can be read in a fraction of the tokens of its HTML.
//
// A small tokenizer and its own stack of open elements, not HTMLRewriter: HTMLRewriter does not
// apply HTML's implied end tags (<li>, <p>, <td> and <tr> without their end tags are reported as
// nested), and calling back into JavaScript for every element and text chunk costs more CPU time
// than Workers Free leaves for a large page. Every scan moves forward, so the time grows with the
// length of the input, however malformed it is.

// The most HTML turned into text at once, by read_file and by the page text index. Converting
// costs CPU time, which Workers Free limits per request and per scheduled run, so this is held to
// what a large page was measured to take
export const TEXT_INPUT_MAX_BYTES = 100 * 1024

export interface HtmlText {
  text: string
  // How much of the input was inside <script>, for telling a page whose content scripts build
  scriptChars: number
}

// Elements whose content is not text to read
const DROPPED = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'math',
  'iframe',
  'object',
  'canvas',
  'select',
  'head',
])
// Elements whose content is raw text: a < inside them is not a tag
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'plaintext'])
const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])
const BLOCK = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'details',
  'dialog',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'header',
  'hgroup',
  'main',
  'nav',
  'p',
  'section',
  'summary',
  'body',
  'html',
])
// A start tag of one of these closes an open <p> (HTML's implied end of a paragraph)
const CLOSES_P = new Set([
  ...BLOCK,
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'ol',
  'ul',
  'pre',
  'table',
  'menu',
])
// Where looking for an element to close implicitly stops
const SCOPE = new Set(['table', 'td', 'th', 'caption', 'html', 'body', 'button', 'template'])
const LIST_SCOPE = new Set([...SCOPE, 'ul', 'ol', 'menu'])
const ROW_SCOPE = new Set(['table', 'tr'])
const TABLE_SCOPE = new Set(['table'])
const HEADING = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
// What may be inside <head>; any other start tag ends it, as when </head> and <body> are left out
const HEAD_CONTENT = new Set([
  'meta',
  'link',
  'title',
  'style',
  'script',
  'base',
  'noscript',
  'template',
])
// How deep the stack of open elements goes. Deeper elements are read as if they had no content of
// their own to close, so looking down the stack never costs more than this, however many tags a
// page leaves open
const MAX_DEPTH = 256

// A tag name, matched in place (sticky) rather than on a copy of the rest of the page
const TAG_NAME = /[a-zA-Z][a-zA-Z0-9-]*/y

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  shy: '',
  zwj: '',
  zwnj: '',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  middot: '·',
  bull: '•',
  deg: '°',
  times: '×',
  divide: '÷',
  plusmn: '±',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
  harr: '↔',
  yen: '¥',
  euro: '€',
  pound: '£',
  cent: '¢',
  sect: '§',
  para: '¶',
}

// Numeric references all, named ones from a short list of the common ones; an unknown name is left
// as written
export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s
  return s.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));?/g,
    (m, dec, hex, name) => {
      if (name !== undefined) return NAMED[name] ?? m
      const cp = dec !== undefined ? Number(dec) : Number.parseInt(hex, 16)
      if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '�'
      return String.fromCodePoint(cp)
    },
  )
}

interface Open {
  name: string
  // Index into the output where a link's text starts, and its href
  linkStart?: number
  href?: string
}

// A line without its trailing spaces and tabs. A loop rather than a regular expression: /[ \t]+$/
// tries again from every space of a long run that is not at the end, which takes time in the square
// of the run's length
const trimLineEnd = (line: string): string => {
  let end = line.length
  while (end > 0) {
    const c = line.charCodeAt(end - 1)
    if (c !== 32 && c !== 9) break
    end--
  }
  return end === line.length ? line : line.slice(0, end)
}

export function htmlToText(html: string): HtmlText {
  const out: string[] = []
  const stack: Open[] = []
  // How many of each element are open, so that asking about one that is not open costs nothing
  const openCount = new Map<string, number>()
  const push = (o: Open) => {
    stack.push(o)
    openCount.set(o.name, (openCount.get(o.name) ?? 0) + 1)
  }
  const pop = (): Open => {
    const o = stack.pop() as Open
    openCount.set(o.name, (openCount.get(o.name) ?? 1) - 1)
    return o
  }
  const lists: { ordered: boolean; n: number }[] = []
  let dropped = 0
  let pre = 0
  let cell = 0
  let rowCells = 0
  let rowHasHeader = false
  const tableRows: number[] = []
  let title = ''
  let inTitle = false
  let scriptChars = 0

  const write = (s: string) => {
    if (dropped === 0) out.push(s)
  }
  const line = () => write(cell > 0 ? ' ' : '\n')
  const block = () => write(cell > 0 ? ' ' : '\n\n')
  const text = (raw: string) => {
    if (inTitle) {
      title += raw
      return
    }
    if (dropped > 0) return
    const s = decodeEntities(raw)
    if (pre > 0) {
      out.push(s)
      return
    }
    const collapsed = s.replace(/\s+/g, ' ')
    if (collapsed === '') return
    const last = out.length > 0 ? (out[out.length - 1] as string) : '\n'
    const atStart = last.endsWith('\n') || last.endsWith(' ')
    out.push(atStart ? collapsed.trimStart() : collapsed)
  }

  const has = (name: string, scope: Set<string>) => {
    if ((openCount.get(name) ?? 0) === 0) return false
    for (let i = stack.length - 1; i >= 0; i--) {
      const n = (stack[i] as Open).name
      if (n === name) return true
      if (scope.has(n)) return false
    }
    return false
  }
  const closeTo = (name: string) => {
    while (stack.length > 0) {
      const top = pop()
      end(top)
      if (top.name === name) return
    }
  }
  const closeIfOpen = (name: string, scope: Set<string>) => {
    if (has(name, scope)) closeTo(name)
  }

  const start = (name: string, attrs: Record<string, string>, selfClosing: boolean) => {
    // Implied end tags
    if (!HEAD_CONTENT.has(name) && name !== 'head') closeIfOpen('head', SCOPE)
    if (CLOSES_P.has(name)) closeIfOpen('p', SCOPE)
    if (name === 'li') closeIfOpen('li', LIST_SCOPE)
    if (name === 'dt' || name === 'dd') {
      closeIfOpen('dt', SCOPE)
      closeIfOpen('dd', SCOPE)
    }
    if (name === 'td' || name === 'th') {
      closeIfOpen('td', ROW_SCOPE)
      closeIfOpen('th', ROW_SCOPE)
    }
    if (name === 'tr' || name === 'tbody' || name === 'thead' || name === 'tfoot') {
      closeIfOpen('tr', TABLE_SCOPE)
    }
    if (name === 'option') closeIfOpen('option', SCOPE)
    // A link inside a link closes the first, as in HTML; nested links would also join their text
    // again at every level
    if (name === 'a') closeIfOpen('a', SCOPE)

    const open: Open = { name }
    if (DROPPED.has(name)) dropped++
    else if (name === 'title') inTitle = true
    else if (HEADING.has(name)) {
      block()
      write(`${'#'.repeat(Number(name[1]))} `)
    } else if (BLOCK.has(name)) block()
    else if (name === 'br') line()
    else if (name === 'hr') {
      block()
      write('---')
      block()
    } else if (name === 'ul' || name === 'ol' || name === 'menu') {
      if (lists.length === 0) block()
      lists.push({ ordered: name === 'ol', n: 0 })
    } else if (name === 'li') {
      line()
      const list = lists[lists.length - 1]
      const indent = '  '.repeat(Math.max(0, lists.length - 1))
      if (list) list.n++
      write(`${indent}${list?.ordered ? `${list.n}.` : '-'} `)
    } else if (name === 'dt') line()
    else if (name === 'dd') {
      line()
      write(': ')
    } else if (name === 'table') {
      block()
      tableRows.push(0)
    } else if (name === 'tr') {
      write('\n| ')
      rowCells = 0
      rowHasHeader = false
    } else if (name === 'td' || name === 'th') {
      if (rowCells > 0) write(' | ')
      rowCells++
      if (name === 'th') rowHasHeader = true
      cell++
    } else if (name === 'pre') {
      block()
      write('```\n')
      pre++
    } else if (name === 'code' && pre === 0) write('`')
    else if (name === 'a') {
      open.linkStart = out.length
      open.href = attrs.href
    } else if (name === 'img') {
      const src = attrs.src ?? ''
      const alt = (attrs.alt ?? '').replace(/\s+/g, ' ').trim()
      write(src === '' || src.startsWith('data:') ? `![${alt}]` : `![${alt}](${src})`)
    }
    if (!VOID.has(name) && !selfClosing && stack.length < MAX_DEPTH) push(open)
    else if (DROPPED.has(name)) dropped--
    else if (!VOID.has(name) && !selfClosing) end(open)
  }

  const end = (open: Open) => {
    const { name } = open
    if (DROPPED.has(name)) dropped = Math.max(0, dropped - 1)
    else if (name === 'title') inTitle = false
    else if (HEADING.has(name) || BLOCK.has(name)) block()
    else if (name === 'ul' || name === 'ol' || name === 'menu') {
      lists.pop()
      if (lists.length === 0) block()
    } else if (name === 'td' || name === 'th') cell = Math.max(0, cell - 1)
    else if (name === 'tr') {
      write(' |')
      const rows = tableRows.length - 1
      if (rows >= 0) {
        if (tableRows[rows] === 0 && rowHasHeader) write(`\n|${' --- |'.repeat(rowCells)}`)
        tableRows[rows] = (tableRows[rows] as number) + 1
      }
    } else if (name === 'table') {
      tableRows.pop()
      block()
    } else if (name === 'pre') {
      pre = Math.max(0, pre - 1)
      write('\n```')
      block()
    } else if (name === 'code' && pre === 0) write('`')
    else if (name === 'a' && open.linkStart !== undefined && dropped === 0) {
      const inner = out.splice(open.linkStart).join('').trim()
      const href = open.href ?? ''
      if (inner === '') return
      out.push(
        href === '' || href.startsWith('#') || /^javascript:/i.test(href)
          ? inner
          : `[${inner}](${href})`,
      )
    }
  }

  const attrRe = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
  let i = 0
  const len = html.length
  while (i < len) {
    const lt = html.indexOf('<', i)
    if (lt === -1) {
      text(html.slice(i))
      break
    }
    if (lt > i) text(html.slice(i, lt))
    const next = html.charCodeAt(lt + 1)
    // <!-- comment -->
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4)
      i = close === -1 ? len : close + 3
      continue
    }
    // <!doctype>, <?...>
    if (next === 33 /* ! */ || next === 63 /* ? */) {
      const close = html.indexOf('>', lt + 2)
      i = close === -1 ? len : close + 1
      continue
    }
    const isEnd = next === 47 /* / */
    const nameStart = isEnd ? lt + 2 : lt + 1
    TAG_NAME.lastIndex = nameStart
    const nameMatch = TAG_NAME.exec(html)
    if (!nameMatch) {
      // A < that does not open a tag is text
      text('<')
      i = lt + 1
      continue
    }
    const name = nameMatch[0].toLowerCase()
    // The end of the tag, skipping > inside quoted attribute values. An unclosed quote ends the
    // document, so nothing is scanned twice
    let j = nameStart + nameMatch[0].length
    let quote = 0
    while (j < len) {
      const c = html.charCodeAt(j)
      if (quote !== 0) {
        const close = html.indexOf(String.fromCharCode(quote), j)
        if (close === -1) {
          j = len
          break
        }
        j = close + 1
        quote = 0
        continue
      }
      if (c === 34 || c === 39) quote = c
      else if (c === 62 /* > */) break
      j++
    }
    const tagEnd = j
    i = Math.min(len, tagEnd + 1)
    if (isEnd) {
      if ((openCount.get(name) ?? 0) > 0) closeTo(name)
      continue
    }
    const body = html.slice(nameStart + nameMatch[0].length, tagEnd)
    const selfClosing = body.trimEnd().endsWith('/')
    const attrs: Record<string, string> = {}
    if (name === 'a' || name === 'img') {
      attrRe.lastIndex = 0
      for (let m = attrRe.exec(body); m !== null; m = attrRe.exec(body)) {
        const key = (m[1] as string).toLowerCase()
        attrs[key] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
      }
    }
    start(name, attrs, selfClosing)
    if (RAW_TEXT.has(name) && !selfClosing && i < len) {
      // Raw text runs to the matching end tag, whatever it holds
      const closeRe = new RegExp(`</${name}[\\s/>]`, 'ig')
      closeRe.lastIndex = i
      const m = closeRe.exec(html)
      const stop = m ? m.index : len
      const raw = html.slice(i, stop)
      if (name === 'script') scriptChars += raw.length
      else if (name === 'title' || name === 'textarea') text(raw)
      const close = m ? html.indexOf('>', m.index) : -1
      i = close === -1 ? len : close + 1
      if (stack[stack.length - 1]?.name === name) closeTo(name)
    }
  }
  while (stack.length > 0) end(pop())

  const body = out
    .join('')
    .split('\n')
    .map(trimLineEnd)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const heading = decodeEntities(title).replace(/\s+/g, ' ').trim()
  return { text: heading ? `Title: ${heading}\n\n${body}`.trim() : body, scriptChars }
}
