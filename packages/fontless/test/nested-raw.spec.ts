import { parse } from 'css-tree'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { transformCSS } from '../src'

vi.mock('css-tree', async (importOriginal) => {
  const original = await importOriginal<typeof import('css-tree')>()
  return {
    ...original,
    parse: vi.fn(original.parse),
  }
})

async function transform(
  css: string,
  processCSSVariables?: boolean | 'font-prefixed-only' | (string & {}),
  extra: { exposeUsage?: (id: string, usages: unknown[]) => void } = {},
) {
  const result = await transformCSS({
    dev: true,
    processCSSVariables,
    fontsToPreload: new Map(),
    exposeUsage: extra.exposeUsage,
    resolveFontFace: family => ({
      fonts: [
        {
          src: [
            { url: `/${family.toLowerCase()}.woff2`, format: 'woff2' },
          ],
        },
      ],
    }),
  }, css, 'some-id')
  return result.toString()
}

describe('nested blocks', () => {
  beforeEach(() => {
    vi.mocked(parse).mockClear()
  })

  it('skips parsing stylesheets with no matching font declarations and still exposes empty usage', async () => {
    const exposeUsage = vi.fn()
    const css = `:root { --color-red: #f00; } .a { font-size: 16px; font-weight: 700; color: var(--color-red); }`

    expect(await transform(css, false, { exposeUsage })).toBe(css)
    expect(await transform(css, 'font-prefixed-only', { exposeUsage })).toBe(css)
    expect(await transform(css, 'theme', { exposeUsage })).toBe(css)
    expect(parse).not.toHaveBeenCalled()
    expect(exposeUsage).toHaveBeenCalledTimes(3)
    expect(exposeUsage).toHaveBeenNthCalledWith(1, 'some-id', [])
    expect(exposeUsage).toHaveBeenNthCalledWith(2, 'some-id', [])
    expect(exposeUsage).toHaveBeenNthCalledWith(3, 'some-id', [])
  })

  it('does not bail out early on whitespace or comments before colons, `font:` shorthand, or matching custom properties', async () => {
    expect(await transform(`.a { font-family : Poppins; }`)).toContain(`src: url("/poppins.woff2")`)
    expect(await transform(`.a { font-family/* comment */: Poppins; }`)).toContain(`src: url("/poppins.woff2")`)
    expect(await transform(`.a { font/***/: 1rem Poppins; }`)).toContain(`src: url("/poppins.woff2")`)
    expect(await transform(`.a { font : 1rem Poppins; }`)).toContain(`src: url("/poppins.woff2")`)
    expect(await transform(`.a { font/* a * b */: 1rem Poppins; }`)).toContain(`src: url("/poppins.woff2")`)
    expect(await transform(`:root { --heading-font-family: Poppins; }`, 'font-prefixed-only')).toContain(`src: url("/poppins.woff2")`)
    expect(await transform(`:root { --theme-sans: Poppins; }`, 'theme')).toContain(`src: url("/poppins.woff2")`)
    expect(await transform(`:root { --any: Poppins; }`, true)).toContain(`src: url("/poppins.woff2")`)
  })

  it('does not backtrack on adjacent or repeated comments after `font`', async () => {
    const adjacent = `.font${'/**/'.repeat(40)} { color: red; }`
    expect(await transform(adjacent)).toBe(adjacent)

    const repeated = `.a{color:red}/*${'font/*'.repeat(4000)}*/`
    expect(await transform(repeated)).toBe(repeated)
  })

  it('does not re-parse custom property values', async () => {
    const css = `:root { --a: initial; --b: 1px solid; --c: var(--a); } .d { --e: 0 0 #0000; color: var(--b); font-family: sans-serif; }`
    expect(await transform(css)).toBe(css)
    expect(parse).toHaveBeenCalledTimes(2)
  })

  it('leaves custom property values with braces but no nested rules untouched', async () => {
    const css = `.a { --open: "{"; --list: [{}]; font-family: var(--open); }`
    expect(await transform(css)).toBe(css)
    // The stylesheet, the two values with braces and the `font-family` value
    expect(parse).toHaveBeenCalledTimes(4)
  })

  it('does not re-parse rule or at-rule preludes containing braces', async () => {
    const css = `.\\{a\\}[data-x="{"] { font-family: sans-serif; } @supports (content: "{") { .b { color: blue; } }`
    expect(await transform(css)).toBe(css)
    expect(parse).toHaveBeenCalledTimes(2)
  })

  it('reuses a parsed font value across family, generic and offset extraction', async () => {
    const css = `.a { font-family: Poppins, sans-serif; }`
    const result = await transform(css)
    expect(result).toContain(`src: url("/poppins.woff2")`)
    const valueParses = vi.mocked(parse).mock.calls.filter(([, options]) => options?.context === 'value')
    expect(valueParses).toHaveLength(1)
    expect(valueParses[0]![0]).toBe('Poppins, sans-serif')
  })

  it('still processes `font-family` and `font` declarations in nested rules', async () => {
    const result = await transform(`.a { --x: initial; div { font-family: Poppins; } a:hover { font-family: Inter; } } .c { p { font: 12px Lato; } }`)
    expect(result).toContain(`src: url("/poppins.woff2")`)
    expect(result).toContain(`src: url("/inter.woff2")`)
    expect(result).toContain(`src: url("/lato.woff2")`)
  })

  it('still processes custom properties in nested rules when `processCSSVariables` is enabled', async () => {
    const result = await transform(`.a { div { --font-heading: Lato; } }`, 'font-prefixed-only')
    expect(result).toContain(`src: url("/lato.woff2")`)
  })
})
