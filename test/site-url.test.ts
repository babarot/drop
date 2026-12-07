import { describe, expect, it } from 'vitest'
import { isUrlLike } from '../shared/api'
import { parseSiteUrl } from '../src/lib/site-url'

// A drop URL as a reference to a Site (ADR-025): read as text, never fetched

const ORIGIN = 'https://drop.test'
const ID = '0b6f3c1e-5a2d-4e8f-9c7b-1d2e3f4a5b6c'
const parse = (ref: string) => parseSiteUrl(ref, ORIGIN)

describe('parseSiteUrl', () => {
  it('reads the id from every form of a Site URL, dropping tokens', () => {
    for (const url of [
      `${ORIGIN}/p/${ID}`,
      `${ORIGIN}/p/${ID}/`,
      `${ORIGIN}/p/${ID}?token=abc.def`,
      `${ORIGIN}/p/${ID}?theme=dark`,
      `${ORIGIN}/p/${ID}/source`,
      ` ${ORIGIN}/p/${ID.toUpperCase()} `,
    ]) {
      expect(parse(url), url).toEqual({ id: ID })
    }
  })

  it('reads the file of a file, share link or history URL, and the version of a history URL', () => {
    expect(parse(`${ORIGIN}/p/${ID}/f/css/a.css`)).toEqual({ id: ID, path: 'css/a.css' })
    expect(parse(`${ORIGIN}/p/${ID}/t/tok/docs/b.html`)).toEqual({ id: ID, path: 'docs/b.html' })
    expect(parse(`${ORIGIN}/p/${ID}/h/tok/3/index.html`)).toEqual({
      id: ID,
      path: 'index.html',
      version: 3,
    })
    expect(parse(`${ORIGIN}/p/${ID}/h/tok/3/`)).toEqual({ id: ID, path: 'index.html', version: 3 })
    expect(parse(`${ORIGIN}/p/${ID}/h/tok/3`)).toEqual({ id: ID, path: 'index.html', version: 3 })
  })

  it('decodes paths as delivery does: percent-encoding, NFC, a directory to its index.html', () => {
    expect(parse(`${ORIGIN}/p/${ID}/f/a%20b.html`)).toEqual({ id: ID, path: 'a b.html' })
    const nfd = encodeURIComponent('図か.html'.normalize('NFD'))
    expect(parse(`${ORIGIN}/p/${ID}/f/${nfd}`)).toEqual({
      id: ID,
      path: '図か.html'.normalize('NFC'),
    })
    expect(parse(`${ORIGIN}/p/${ID}/f/docs/`)).toEqual({ id: ID, path: 'docs/index.html' })
    expect(parse(`${ORIGIN}/p/${ID}/f/a%2Fb.html`)).toHaveProperty('error')
    expect(parse(`${ORIGIN}/p/${ID}/f/%2E%2E/x.html`)).toHaveProperty('error')
  })

  it('refuses URLs of other hosts and URLs that name no Site, and leaves names alone', () => {
    expect(parse(`https://evil.test/p/${ID}`)).toHaveProperty('error')
    expect(parse(`http://drop.test/p/${ID}`)).toHaveProperty('error')
    expect(parse(`${ORIGIN}/sites`)).toHaveProperty('error')
    expect(parse(`${ORIGIN}/p/not-an-id`)).toHaveProperty('error')
    expect(parse(`${ORIGIN}/p/${ID}/x/y`)).toHaveProperty('error')
    expect(parse(`${ORIGIN}/p/${ID}/h/tok/0/`)).toHaveProperty('error')
    expect(parse('https://')).toHaveProperty('error')
    expect(parse(ID)).toBeNull()
    expect(parse('notes')).toBeNull()
    expect(parse('drop.test/p/x')).toBeNull()
  })

  it('treats every http(s) reference as a URL, whatever its case', () => {
    expect(isUrlLike('HTTPS://drop.test')).toBe(true)
    expect(isUrlLike(' http://x')).toBe(true)
    expect(isUrlLike('httpx://x')).toBe(false)
    expect(isUrlLike('notes')).toBe(false)
  })
})
