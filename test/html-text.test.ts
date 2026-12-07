import { describe, expect, it } from 'vitest'
import { decodeEntities, htmlToText } from '../src/lib/html-text'

// HTML as Markdown-like text, for reading a page in fewer tokens

const text = (html: string) => htmlToText(html).text

describe('htmlToText', () => {
  it('keeps the title, headings, paragraphs, links and images', () => {
    expect(
      text(
        '<html><head><title>Report</title></head><body><h1>Top</h1><p>One <a href="b.html">link</a> and <strong>bold</strong>.</p><h2>Sub</h2><p>Two <img src="a.png" alt="fig"> <img src="data:image/png;base64,AA" alt="inline"></p></body></html>',
      ),
    ).toBe(
      'Title: Report\n\n# Top\n\nOne [link](b.html) and bold.\n\n## Sub\n\nTwo ![fig](a.png) ![inline]',
    )
  })

  it('applies implied end tags, so siblings stay siblings', () => {
    expect(text('<ul><li>a<li>b<ul><li>c</ul><li>d</ul>')).toBe('- a\n- b\n  - c\n- d')
    expect(text('<ol><li>a<li>b</ol>')).toBe('1. a\n2. b')
    expect(text('<p>one<p>two')).toBe('one\n\ntwo')
    expect(text('<table><tr><th>k<th>v<tr><td>x<td>1<tr><td>y<td>2</table>')).toBe(
      '| k | v |\n| --- | --- |\n| x | 1 |\n| y | 2 |',
    )
    expect(text('<dl><dt>term<dd>meaning</dl>')).toBe('term\n: meaning')
    expect(text('<a href="1">one<a href="2">two</a>')).toBe('[one](1)[two](2)')
  })

  it('keeps <pre> as it is and marks code', () => {
    expect(text('<pre>a\n  b &lt;c&gt;</pre><p>x <code>f()</code></p>')).toBe(
      '```\na\n  b <c>\n```\n\nx `f()`',
    )
  })

  it('drops scripts, styles, svg and the like, and counts the script', () => {
    const r = htmlToText(
      '<style>p{}</style><script>if (a < b) document.write("<p>x</p>")</script><svg><text>s</text></svg><noscript>n</noscript><template><p>t</p></template><p>kept</p>',
    )
    expect(r.text).toBe('kept')
    expect(r.scriptChars).toBe('if (a < b) document.write("<p>x</p>")'.length)
  })

  it('does not read a < inside raw text as a tag', () => {
    expect(text('<title>a <b> c</title><textarea><p>t</p></textarea>')).toBe(
      'Title: a <b> c\n\n<p>t</p>',
    )
  })

  it('collapses whitespace and decodes entities', () => {
    expect(text('<p>  a\n\n   b&nbsp;&amp;&#x3042;&#12354;&unknown;  </p>')).toBe(
      'a b &ああ&unknown;',
    )
    expect(text('<head><title>t</title><p>no head end</p>')).toBe('Title: t\n\nno head end')
  })

  it('takes time in proportion to the input, however malformed', () => {
    for (const bad of [
      '<a "'.repeat(30000),
      '<!-- x'.repeat(20000),
      '<div>'.repeat(20000),
      `<p>${'<li>'.repeat(20000)}`,
      '<'.repeat(100000),
      `<pre>${' '.repeat(100000)}x</pre>`,
      `<a href="${' '.repeat(100000)}x">a</a>`,
      `<p>a${' \t'.repeat(50000)}b</p>`,
      `${'<a href="x">a'.repeat(8000)}`,
    ]) {
      const start = performance.now()
      htmlToText(bad)
      expect(performance.now() - start, bad.slice(0, 8)).toBeLessThan(500)
    }
  })
})

describe('decodeEntities', () => {
  it('decodes numeric references and common names, and leaves unknown names', () => {
    expect(decodeEntities('&lt;&gt;&quot;&apos;&#39;&#x1F600;&copy;&foo;')).toBe("<>\"''😀©&foo;")
    expect(decodeEntities('&#0;&#xD800;&#x110000;')).toBe('���')
  })
})
