import type { RollupPlugin } from 'unplugin'
import postcss from 'postcss'
import { describe, expect, it } from 'vitest'
import { FontaineTransform } from '../src'
import fontaine from '../src/postcss'

async function transform(css: string) {
  const plugin = FontaineTransform.rollup({
    fallbacks: ['Arial', 'Segoe UI'],
  }) as RollupPlugin
  const result = await ((plugin.transform as any).handler)(css, 'test.css')
  return result?.code as string
}

describe('static bold faces', () => {
  it('uses bold local names for a 700 fallback face', async () => {
    const out = await transform(`
      @font-face {
        font-family: Poppins;
        src: url('poppins-bold.ttf');
        font-weight: 700;
      }
    `)
    expect(out).toContain('local("Segoe UI Bold")')
    expect(out).not.toContain('local("Segoe UI Regular")')
  })
})

describe('static bold faces (postcss)', () => {
  it('uses bold local names for a 700 fallback face', async () => {
    const out = await postcss([
      fontaine({
        fallbacks: ['Arial', 'Segoe UI'],
      }),
    ]).process(`
      @font-face {
        font-family: Poppins;
        src: url('poppins-bold.ttf');
        font-weight: 700;
      }
    `, { from: undefined }).then(r => r.css)
    expect(out).toContain('local("Segoe UI Bold")')
    expect(out).not.toContain('local("Segoe UI Regular")')
  })

  it('keeps regular local names for a 400 fallback face', async () => {
    const out = await transform(`
      @font-face {
        font-family: Poppins;
        src: url('poppins.ttf');
        font-weight: 400;
      }
    `)
    expect(out).toContain('local("Segoe UI Regular")')
    expect(out).not.toContain('local("Segoe UI Bold")')
  })
})
