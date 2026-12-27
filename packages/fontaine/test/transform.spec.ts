import type { RollupPlugin } from 'unplugin'
import type { FontaineTransformOptions } from '../src/transform'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fromUrl } from '@capsizecss/unpack'
import { fromFile } from '@capsizecss/unpack/fs'
import { parse } from 'css-tree'
import { describe, expect, it, vi } from 'vitest'
import { FontaineTransform } from '../src'
import { PARSE_OPTIONS } from '../src/css'
import { blankLineComments, extractCssImports } from '../src/transform'

vi.mock('@capsizecss/unpack', { spy: true })
vi.mock('@capsizecss/unpack/fs', { spy: true })
vi.mock('css-tree', { spy: true })

describe('fontaine transform', () => {
  it('should not process non-CSS files', async () => {
    expect(await transform('.foo { font-family: Poppins; }', {}, 'test.vue')).toBeUndefined()
    expect(await transform('.foo { font-family: Poppins; }', {}, 'test.vue?lang=.css')).not.toBeUndefined()
  })

  it('should add fallback font family to `font-family` properties', async () => {
    expect(await transform(`
      .foo {
        font-family: Poppins;
      }
      .bar {
        font-family: var(--font-family, Poppins);
      }
      .baz {
        font-family: "Poppins Regular";
      }
    `))
      .toMatchInlineSnapshot(`
        ".foo {
          font-family: Poppins, "Poppins fallback";
        }
        .bar {
          font-family: var(--font-family, Poppins);
        }
        .baz {
          font-family: "Poppins Regular", "Poppins Regular fallback";
        }"
      `)
  })

  it('should not add fallbacks for generic families or CSS-wide keywords', async () => {
    for (const value of [
      'sans-serif',
      'monospace',
      'system-ui',
      'inherit',
      'initial',
      'unset',
      'revert',
      'revert-layer',
    ]) {
      expect(await transform(`.foo { font-family: ${value}; }`)).toBeUndefined()
    }
  })

  it('should add a fallback for a real family followed by a generic family', async () => {
    expect(await transform('.foo { font-family: Poppins, sans-serif; }'))
      .toMatchInlineSnapshot(`".foo { font-family: Poppins, "Poppins fallback", sans-serif; }"`)
  })

  it('should add a fallback after an unquoted multi-word family', async () => {
    expect(await transform('.foo { font-family: Open Sans, sans-serif; }'))
      .toMatchInlineSnapshot(`".foo { font-family: Open Sans, "Open Sans fallback", sans-serif; }"`)
    expect(await transform('.foo { font-family: Open Sans; }'))
      .toMatchInlineSnapshot(`".foo { font-family: Open Sans, "Open Sans fallback"; }"`)
  })

  it('should add additional @font-face declarations', async () => {
    expect(await transform(`
      @font-face {
        font-family: Poppins;
        src: url('poppins.ttf');
      }
    `))
      .toMatchInlineSnapshot(`
      "@font-face {
        font-family: "Poppins fallback";
        src: local("Segoe UI"), local("Segoe UI Regular"), local("SegoeUI-Regular"), local("SegoeUI");
        size-adjust: 112.7753%;
        ascent-override: 93.1055%;
        descent-override: 31.0352%;
        line-gap-override: 8.8672%;
      }
      @font-face {
        font-family: "Poppins fallback";
        src: local("Arial"), local("Arial Regular"), local("Arial-Regular"), local("ArialMT");
        size-adjust: 112.1577%;
        ascent-override: 93.6182%;
        descent-override: 31.2061%;
        line-gap-override: 8.916%;
      }
      @font-face {
        font-family: Poppins;
        src: url('poppins.ttf');
      }"
    `)
  })

  it('should add additional font properties to declarations', async () => {
    expect(await transform(`
      @font-face {
        font-family: Poppins;
        src: url('poppins.ttf');
        font-weight: 700;
        font-style: oblique 10deg;
        font-stretch: 75%;
    }`)).toMatchInlineSnapshot(`
      "@font-face {
        font-family: "Poppins fallback";
        src: local("Segoe UI Bold"), local("SegoeUI-Bold");
        size-adjust: 108.3988%;
        ascent-override: 96.8646%;
        descent-override: 32.2882%;
        line-gap-override: 9.2252%;
        font-weight: 700;
        font-style: oblique 10deg;
        font-stretch: 75%;
      }
      @font-face {
        font-family: "Poppins fallback";
        src: local("Arial Bold"), local("Arial-Bold"), local("Arial-BoldMT");
        size-adjust: 107.296%;
        ascent-override: 97.8601%;
        descent-override: 32.62%;
        line-gap-override: 9.32%;
        font-weight: 700;
        font-style: oblique 10deg;
        font-stretch: 75%;
      }
      @font-face {
        font-family: Poppins;
        src: url('poppins.ttf');
        font-weight: 700;
        font-style: oblique 10deg;
        font-stretch: 75%;
          }"
    `)
  })

  it.each([
    ['400', 'local("Arial"), local("Arial Regular"), local("Arial-Regular"), local("ArialMT")', '112.1577%'],
    ['100 900', 'local("Arial"), local("Arial Regular"), local("Arial-Regular"), local("ArialMT")', '112.1577%'],
    ['600', 'local("Arial Bold"), local("Arial-Bold"), local("Arial-BoldMT")', '107.296%'],
    ['bold', 'local("Arial Bold"), local("Arial-Bold"), local("Arial-BoldMT")', '107.296%'],
  ])('should match the fallback face to `font-weight: %s`', async (weight, src, sizeAdjust) => {
    const result = await transform(`
      @font-face {
        font-family: Poppins;
        src: url('poppins.ttf');
        font-weight: ${weight};
      }
    `, {
      fallbacks: ['Arial'],
    })
    expect(result).toContain(`src: ${src};`)
    expect(result).toContain(`size-adjust: ${sizeAdjust};`)
  })

  it('should read metrics from URLs', async () => {
    await transform(`
      @font-face {
        font-family: 'Unique Font';
        src: url('https://roe.dev/my.ttf');
      }
    `)
    expect(fromUrl).toHaveBeenCalledWith('https://roe.dev/my.ttf')
  })

  it('should read metrics from an absolute path returned by `resolvePath`', async () => {
    // @ts-expect-error not typed as mock
    fromFile.mockReset()
    const font = fileURLToPath(new URL('./resolve-path.ttf', import.meta.url))
    await transform(`
      @font-face {
        font-family: 'Unique Font';
        src: url('/fonts/resolve-path.ttf');
      }
    `, {
      resolvePath: () => font,
    })
    expect(fromFile).toHaveBeenCalledWith(font)
  })

  it('should read metrics from local paths', async () => {
    // @ts-expect-error not typed as mock
    fromFile.mockReset()
    await transform(`
      @font-face {
        font-family: 'Unique Font';
        src: url('./resolve-path.ttf');
      }
    `, {
      resolvePath: id => new URL(id, import.meta.url),
    })
    expect(fromFile).toHaveBeenCalledWith(fileURLToPath(new URL('./resolve-path.ttf', import.meta.url)))

    // @ts-expect-error not typed as mock
    fromFile.mockReset()
    const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
    await transform(`
      @font-face {
        font-family: 'Unique Font';
        src: url('./relative-to-importer.ttf');
      }
    `, {}, cssFilename)
    expect(fromFile).toHaveBeenCalledWith(fileURLToPath(new URL('./relative-to-importer.ttf', import.meta.url)))
  })

  it('should resolve bare relative paths against the stylesheet, falling back to `resolvePath`', async () => {
    // @ts-expect-error not typed as mock
    fromFile.mockReset()
    const resolvePath = vi.fn((id: string) => id)
    const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
    await transform(`
      @font-face {
        font-family: 'Unique Font';
        src: url('fonts/my.ttf');
      }
    `, { resolvePath }, cssFilename)
    expect(fromFile).toHaveBeenCalledWith(fileURLToPath(new URL('./fonts/my.ttf', import.meta.url)))
    expect(resolvePath).toHaveBeenCalledWith('fonts/my.ttf')
  })

  it('should not resolve root-relative, protocol-relative or absolute URLs against the stylesheet', async () => {
    const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
    const resolvePath = vi.fn((id: string) => id)

    for (const src of ['/fonts/my.ttf', '//example.com/my.ttf', 'https://example.com/my.ttf']) {
      await transform(`
        @font-face {
          font-family: 'Unique Font';
          src: url('${src}');
        }
      `, { resolvePath }, cssFilename)
      expect(resolvePath).toHaveBeenCalledWith(src)
    }
  })

  it('should ignore query strings and fragments in font URLs', async () => {
    for (const suffix of ['?v=1', '#iefix']) {
      // @ts-expect-error not typed as mock
      fromFile.mockReset()
      const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
      await transform(`
        @font-face {
          font-family: 'Unique Font';
          src: url('./my.ttf${suffix}');
        }
      `, {}, cssFilename)
      expect(fromFile).toHaveBeenCalledWith(fileURLToPath(new URL('./my.ttf', import.meta.url)))
    }
  })

  it('should pass bare package specifiers to `resolvePath`', async () => {
    const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))

    for (const src of ['~@fake-fontsource/dm-sans/files/a.woff2', '@fake-fontsource/dm-sans/files/b.woff2']) {
      const resolvePath = vi.fn((id: string) => id)
      await transform(`
        @font-face {
          font-family: 'Unique Font';
          src: url('${src}');
        }
      `, { resolvePath }, cssFilename)
      expect(resolvePath).toHaveBeenCalledWith(src)
    }
  })

  it('should prefer the stylesheet-relative path when it yields metrics', async () => {
    // @ts-expect-error not typed as mock
    fromFile.mockResolvedValueOnce({
      familyName: 'Resolvable Font',
      ascent: 1000,
      descent: 200,
      lineGap: 0,
      unitsPerEm: 1000,
      xWidthAvg: 500,
    })

    const resolvePath = vi.fn((id: string) => id)
    const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
    await transform(`
      @font-face {
        font-family: 'Resolvable Font';
        src: url('fonts/resolvable.woff2');
      }
    `, { resolvePath }, cssFilename)

    expect(fromFile).toHaveBeenCalledWith(fileURLToPath(new URL('./fonts/resolvable.woff2', import.meta.url)))
    expect(resolvePath).not.toHaveBeenCalled()
  })

  it('should generate @font-face rules for fonts pulled in via CSS `@import`', async () => {
    const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
    expect(await transform(`
      @import "./fixtures/imported.css";
      .foo {
        font-family: Poppins;
      }
    `, {}, cssFilename))
      .toMatchInlineSnapshot(`
        "@import "./fixtures/imported.css";
        @font-face {
          font-family: "Poppins fallback";
          src: local("Segoe UI"), local("Segoe UI Regular"), local("SegoeUI-Regular"), local("SegoeUI");
          size-adjust: 112.7753%;
          ascent-override: 93.1055%;
          descent-override: 31.0352%;
          line-gap-override: 8.8672%;
          font-weight: 400;
        }

        @font-face {
          font-family: "Poppins fallback";
          src: local("Arial"), local("Arial Regular"), local("Arial-Regular"), local("ArialMT");
          size-adjust: 112.1577%;
          ascent-override: 93.6182%;
          descent-override: 31.2061%;
          line-gap-override: 8.916%;
          font-weight: 400;
        }

        .foo {
          font-family: Poppins, "Poppins fallback";
        }"
      `)
  })

  it('should follow nested and circular CSS `@import`s without looping', async () => {
    const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
    const result = await transform(`
      @import "./fixtures/nested.css";
      .foo {
        font-family: Poppins;
      }
    `, {}, cssFilename)
    expect(result).toContain('font-family: "Poppins fallback"')
  })

  it('should strip line comments from imported SCSS files', async () => {
    const scssFilename = fileURLToPath(new URL('./test.scss', import.meta.url))
    const result = await transform(`
      @import "./fixtures/imported-with-comments.scss";
      .foo {
        font-family: Poppins;
      }
    `, {}, scssFilename)
    expect(result).toContain('font-family: "Poppins fallback"')
  })

  it('should ignore `@import`s gated behind a non-`supports` function', async () => {
    const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
    const result = await transform(`
      @import url("./fixtures/imported.css") layer(base);
      .foo {
        font-family: Poppins;
      }
    `, {}, cssFilename)
    expect(result).toContain('font-family: "Poppins fallback"')
  })

  it('should ignore font-family declarations that cannot be parsed as a value', async () => {
    const result = await transform(`
      .foo {
        font-family: ~broken~;
      }
    `, {})
    expect(result).toBeUndefined()
  })

  it('should resolve `~`-prefixed imports in SCSS files with line comments', async () => {
    const scssFilename = fileURLToPath(new URL('./fixtures/with-comments.scss', import.meta.url))
    const scss = await readFile(scssFilename, 'utf-8')
    expect(await transform(scss, {}, scssFilename))
      .toMatchInlineSnapshot(`
        "// [Poppins Variable]
        @import "~@fake-fontsource/dm-sans";
        @font-face {
          font-family: "Poppins fallback";
          src: local("Segoe UI"), local("Segoe UI Regular"), local("SegoeUI-Regular"), local("SegoeUI");
          size-adjust: 112.7753%;
          ascent-override: 93.1055%;
          descent-override: 31.0352%;
          line-gap-override: 8.8672%;
          font-weight: 400;
        }

        @font-face {
          font-family: "Poppins fallback";
          src: local("Arial"), local("Arial Regular"), local("Arial-Regular"), local("ArialMT");
          size-adjust: 112.1577%;
          ascent-override: 93.6182%;
          descent-override: 31.2061%;
          line-gap-override: 8.916%;
          font-weight: 400;
        }

        // url(https://example.com/not-a-comment.css)
        .foo {
          font-family: Poppins, "Poppins fallback";
        }"
      `)
  })

  it('should not treat `//` inside strings, comments or `url()` as a line comment', async () => {
    expect(await transform(`
      /* https://example.com/block.css */
      .foo {
        background: url(https://example.com/a.png);
        content: 'https://example.com';
        font-family: Poppins;
      }
    `, {}, 'test.scss'))
      .toMatchInlineSnapshot(`
        "/* https://example.com/block.css */
        .foo {
          background: url(https://example.com/a.png);
          content: 'https://example.com';
          font-family: Poppins, "Poppins fallback";
        }"
      `)
  })

  it('should tolerate unterminated strings, comments and `url()` in SCSS', async () => {
    expect(await transform(`.foo { font-family: Poppins; } /* unterminated`, {}, 'test.scss'))
      .toContain('"Poppins fallback"')
    expect(await transform(`.foo { font-family: Poppins; } // trailing`, {}, 'test.scss'))
      .toContain('"Poppins fallback"')
    expect(await transform(`.foo { font-family: Poppins; background: url(unterminated`, {}, 'test.scss'))
      .toContain('"Poppins fallback"')
    expect(await transform(`.foo { font-family: Poppins; content: 'unterminated`, {}, 'test.scss'))
      .toContain('"Poppins fallback"')
  })

  it('should ignore conditional, remote and unresolvable CSS `@import`s', async () => {
    const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
    const result = await transform(`
      @import "./fixtures/imported.css" screen and (max-width: 600px);
      @import "./fixtures/imported.css" supports(display: flex);
      @import url("https://example.com/font.css");
      @import "./fixtures/missing.css";
      @import "@missing/pkg/font.css";
      @import "magic-string";
      .foo {
        font-family: Poppins;
      }
    `, {}, cssFilename)
    expect(result).not.toContain('@font-face')
  })

  it('should ignore unsupported extensions', async () => {
    // @ts-expect-error not typed as mock
    fromFile.mockReset()
    await transform(`
      @font-face {
        font-family: 'Unique Font';
        src: url('./unsupported.wasm');
      }
    `, {
      resolvePath: id => new URL(id, import.meta.url),
    })
    expect(fromFile).not.toHaveBeenCalled()
  })

  it('should allow skipping font-face generation', async () => {
    const result = await transform(`
      @font-face {
        font-family: Poppins;
        src: url('poppins.ttf');
      }
    `, {
      skipFontFaceGeneration: () => true,
    })
    expect(result).toBeUndefined()
  })

  it('should skip generating font face declarations for unsupported fallbacks', async () => {
    const result = await transform(`
      @font-face {
        font-family: Poppins;
        src: url('poppins.ttf');
      }
    `, {
      fallbacks: ['Bingle Bob the Unknown Font'],
    })
    expect(result).toBeUndefined()
  })

  it('should use specific fallbacks for different font families', async () => {
    expect(await transform(`
      @font-face {
        font-family: Poppins;
        src: url('poppins.ttf');
      }
      @font-face {
        font-family: 'JetBrains Mono';
        src: url('jetbrains-mono.ttf');
      }
    `, {
      fallbacks: {
        'Poppins': ['Helvetica Neue'],
        'JetBrains Mono': ['Courier New'],
      },
    }))
      .toMatchInlineSnapshot(`
        "@font-face {
          font-family: "Poppins fallback";
          src: local("Helvetica Neue"), local("Helvetica Neue Regular"), local("HelveticaNeue-Regular"), local("HelveticaNeue");
          size-adjust: 111.1111%;
          ascent-override: 94.5%;
          descent-override: 31.5%;
          line-gap-override: 9%;
        }
        @font-face {
          font-family: Poppins;
          src: url('poppins.ttf');
        }
        @font-face {
          font-family: "JetBrains Mono fallback";
          src: local("Courier New"), local("Courier New Regular"), local("CourierNew-Regular"), local("CourierNewPSMT");
          size-adjust: 99.9837%;
          ascent-override: 102.0166%;
          descent-override: 30.0049%;
          line-gap-override: 0%;
        }
        @font-face {
          font-family: 'JetBrains Mono';
          src: url('jetbrains-mono.ttf');
        }"
      `)
  })

  it('should handle font families not specified in fallbacks object by using category defaults', async () => {
    // @ts-expect-error not typed as mock
    fromFile.mockReset()
    // @ts-expect-error not typed as mock
    fromFile.mockResolvedValueOnce({
      familyName: 'UnknownFont',
      capHeight: 1000,
      ascent: 1000,
      descent: 200,
      lineGap: 0,
      unitsPerEm: 1000,
      xWidthAvg: 500,
      category: 'sans-serif',
    })

    const result = await transform(`
      @font-face {
        font-family: UnknownFont;
        src: url('unknownfont-category-defaults.ttf');
      }
    `, {
      fallbacks: {
        'Poppins': ['Helvetica Neue'],
        'JetBrains Mono': ['Courier New'],
      },
      resolvePath: id => new URL(id, import.meta.url),
    })

    expect(fromFile).toHaveBeenCalledWith(fileURLToPath(new URL('./unknownfont-category-defaults.ttf', import.meta.url)))
    expect(result).toContain('@font-face')
    expect(result).toContain('UnknownFont fallback')
  })

  describe('category-aware fallbacks', () => {
    it('should use serif preset for serif fonts', async () => {
      expect(await transform(`
        @font-face {
          font-family: Lora;
          src: url('lora.ttf');
        }
      `, {
        fallbacks: {},
      }))
        .toMatchInlineSnapshot(`
          "@font-face {
            font-family: "Lora fallback";
            src: local("Liberation Serif"), local("Liberation Serif Regular"), local("LiberationSerif-Regular");
            size-adjust: 115.2%;
            ascent-override: 87.3264%;
            descent-override: 23.7847%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "Lora fallback";
            src: local("Noto Serif"), local("Noto Serif Regular"), local("NotoSerif-Regular");
            size-adjust: 97.2973%;
            ascent-override: 103.3944%;
            descent-override: 28.1611%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "Lora fallback";
            src: local("Georgia"), local("Georgia Regular"), local("Georgia-Regular");
            size-adjust: 104.9796%;
            ascent-override: 95.8281%;
            descent-override: 26.1003%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "Lora fallback";
            src: local("Times New Roman"), local("Times New Roman Regular"), local("TimesNewRoman-Regular"), local("TimesNewRomanPSMT");
            size-adjust: 115.2%;
            ascent-override: 87.3264%;
            descent-override: 23.7847%;
            line-gap-override: 0%;
          }
          @font-face {
              font-family: Lora;
              src: url('lora.ttf');
            }"
        `)
    })

    it('should use sans-serif preset for sans-serif fonts', async () => {
      expect(await transform(`
        @font-face {
          font-family: Poppins;
          src: url('poppins.ttf');
        }
      `, {
        fallbacks: {},
      }))
        .toMatchInlineSnapshot(`
          "@font-face {
            font-family: "Poppins fallback";
            src: local("Liberation Sans"), local("Liberation Sans Regular"), local("LiberationSans-Regular");
            size-adjust: 112.1577%;
            ascent-override: 93.6182%;
            descent-override: 31.2061%;
            line-gap-override: 8.916%;
          }
          @font-face {
            font-family: "Poppins fallback";
            src: local("Noto Sans"), local("Noto Sans Regular"), local("NotoSans-Regular");
            size-adjust: 105.4852%;
            ascent-override: 99.54%;
            descent-override: 33.18%;
            line-gap-override: 9.48%;
          }
          @font-face {
            font-family: "Poppins fallback";
            src: local("Arial"), local("Arial Regular"), local("Arial-Regular"), local("ArialMT");
            size-adjust: 112.1577%;
            ascent-override: 93.6182%;
            descent-override: 31.2061%;
            line-gap-override: 8.916%;
          }
          @font-face {
            font-family: "Poppins fallback";
            src: local("Helvetica Neue"), local("Helvetica Neue Regular"), local("HelveticaNeue-Regular"), local("HelveticaNeue");
            size-adjust: 111.1111%;
            ascent-override: 94.5%;
            descent-override: 31.5%;
            line-gap-override: 9%;
          }
          @font-face {
            font-family: "Poppins fallback";
            src: local("Segoe UI"), local("Segoe UI Regular"), local("SegoeUI-Regular"), local("SegoeUI");
            size-adjust: 112.7753%;
            ascent-override: 93.1055%;
            descent-override: 31.0352%;
            line-gap-override: 8.8672%;
          }
          @font-face {
              font-family: Poppins;
              src: url('poppins.ttf');
            }"
        `)
    })

    it('should use monospace preset for monospace fonts', async () => {
      expect(await transform(`
        @font-face {
          font-family: 'JetBrains Mono';
          src: url('jetbrains-mono.ttf');
        }
      `, {
        fallbacks: {},
      }))
        .toMatchInlineSnapshot(`
          "@font-face {
            font-family: "JetBrains Mono fallback";
            src: local("Liberation Mono"), local("Liberation Mono Regular"), local("LiberationMono-Regular");
            size-adjust: 99.9837%;
            ascent-override: 102.0166%;
            descent-override: 30.0049%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "JetBrains Mono fallback";
            src: local("Noto Sans Mono"), local("Noto Sans Mono Regular"), local("NotoSansMono-Regular");
            size-adjust: 100%;
            ascent-override: 102%;
            descent-override: 30%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "JetBrains Mono fallback";
            src: local("Roboto Mono"), local("Roboto Mono Regular"), local("RobotoMono-Regular");
            size-adjust: 99.9837%;
            ascent-override: 102.0166%;
            descent-override: 30.0049%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "JetBrains Mono fallback";
            src: local("Courier New"), local("Courier New Regular"), local("CourierNew-Regular"), local("CourierNewPSMT");
            size-adjust: 99.9837%;
            ascent-override: 102.0166%;
            descent-override: 30.0049%;
            line-gap-override: 0%;
          }
          @font-face {
              font-family: 'JetBrains Mono';
              src: url('jetbrains-mono.ttf');
            }"
        `)
    })

    it('should allow custom category fallback overrides', async () => {
      expect(await transform(`
        @font-face {
          font-family: Lora;
          src: url('lora.ttf');
        }
      `, {
        fallbacks: {},
        categoryFallbacks: {
          serif: ['Georgia'],
        },
      }))
        .toMatchInlineSnapshot(`
          "@font-face {
            font-family: "Lora fallback";
            src: local("Georgia"), local("Georgia Regular"), local("Georgia-Regular");
            size-adjust: 104.9796%;
            ascent-override: 95.8281%;
            descent-override: 26.1003%;
            line-gap-override: 0%;
          }
          @font-face {
              font-family: Lora;
              src: url('lora.ttf');
            }"
        `)
    })

    it('should prioritize per-family overrides over category fallbacks', async () => {
      expect(await transform(`
        @font-face {
          font-family: Lora;
          src: url('lora.ttf');
        }
      `, {
        fallbacks: {
          Lora: ['Arial'],
        },
        categoryFallbacks: {
          serif: ['Georgia'],
        },
      }))
        .toMatchInlineSnapshot(`
          "@font-face {
            font-family: "Lora fallback";
            src: local("Arial"), local("Arial Regular"), local("Arial-Regular"), local("ArialMT");
            size-adjust: 104.9796%;
            ascent-override: 95.8281%;
            descent-override: 26.1003%;
            line-gap-override: 0%;
          }
          @font-face {
              font-family: Lora;
              src: url('lora.ttf');
            }"
        `)
    })

    it('should fall back to sans-serif preset when font has no category', async () => {
      // @ts-expect-error not typed as mock
      fromFile.mockReset()
      // @ts-expect-error not typed as mock
      fromFile.mockResolvedValueOnce({
        familyName: 'UnknownFont',
        capHeight: 1000,
        ascent: 1000,
        descent: 200,
        lineGap: 0,
        unitsPerEm: 1000,
        xWidthAvg: 500,
        // No category field
      })

      expect(await transform(`
        @font-face {
          font-family: UnknownFont;
          src: url('unknownfont-no-category.ttf');
        }
      `, {
        fallbacks: {},
        resolvePath: id => new URL(id, import.meta.url),
      }))
        .toMatchInlineSnapshot(`
          "@font-face {
            font-family: "UnknownFont fallback";
            src: local("Liberation Sans"), local("Liberation Sans Regular"), local("LiberationSans-Regular");
            size-adjust: 112.1577%;
            ascent-override: 89.1602%;
            descent-override: 17.832%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "UnknownFont fallback";
            src: local("Noto Sans"), local("Noto Sans Regular"), local("NotoSans-Regular");
            size-adjust: 105.4852%;
            ascent-override: 94.8%;
            descent-override: 18.96%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "UnknownFont fallback";
            src: local("Arial"), local("Arial Regular"), local("Arial-Regular"), local("ArialMT");
            size-adjust: 112.1577%;
            ascent-override: 89.1602%;
            descent-override: 17.832%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "UnknownFont fallback";
            src: local("Helvetica Neue"), local("Helvetica Neue Regular"), local("HelveticaNeue-Regular"), local("HelveticaNeue");
            size-adjust: 111.1111%;
            ascent-override: 90%;
            descent-override: 18%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "UnknownFont fallback";
            src: local("Segoe UI"), local("Segoe UI Regular"), local("SegoeUI-Regular"), local("SegoeUI");
            size-adjust: 112.7753%;
            ascent-override: 88.6719%;
            descent-override: 17.7344%;
            line-gap-override: 0%;
          }
          @font-face {
              font-family: UnknownFont;
              src: url('unknownfont-no-category.ttf');
            }"
        `)
    })

    it('should respect legacy global fallbacks array', async () => {
      expect(await transform(`
        @font-face {
          font-family: Lora;
          src: url('lora.ttf');
        }
      `))
        .toMatchInlineSnapshot(`
          "@font-face {
            font-family: "Lora fallback";
            src: local("Segoe UI"), local("Segoe UI Regular"), local("SegoeUI-Regular"), local("SegoeUI");
            size-adjust: 105.5577%;
            ascent-override: 95.3033%;
            descent-override: 25.9574%;
            line-gap-override: 0%;
          }
          @font-face {
            font-family: "Lora fallback";
            src: local("Arial"), local("Arial Regular"), local("Arial-Regular"), local("ArialMT");
            size-adjust: 104.9796%;
            ascent-override: 95.8281%;
            descent-override: 26.1003%;
            line-gap-override: 0%;
          }
          @font-face {
              font-family: Lora;
              src: url('lora.ttf');
            }"
        `)
    })
  })

  describe('deferred parsing and early bailout', () => {
    it('should skip parsing when code has no @font-face, @import, or font-family', async () => {
      vi.mocked(parse).mockClear()
      for (const css of [
        `.card { display: grid; color: red; background: linear-gradient(red, blue); }`,
        `:root { --font-family: Poppins; --my-font-family: Inter; }`,
        `.font-family-mono, .my-font-family { color: red; }`,
      ]) {
        expect(await transform(css, {}, 'app.css')).toBeUndefined()
        expect(await transform(css, {}, 'app.scss')).toBeUndefined()
      }
      expect(parse).not.toHaveBeenCalled()
    })

    it('should parse stylesheets lazily and only re-parse relevant values', async () => {
      vi.mocked(parse).mockClear()
      const result = await transform([
        '@charset "utf-8";',
        '@media screen {',
        '  .card:where(.active) {',
        '    color: red;',
        '    background: linear-gradient(135deg, #000, #fff);',
        '    font-family: /* lead */ Poppins, sans-serif !important;',
        '  }',
        '}',
        '.title {',
        '  FONT-FAMILY: Open /* mid */ Sans !important;',
        '}',
        '.spaced {',
        '  font-family /* comment */ : Poppins;',
        '}',
        '.quote {',
        '  font-family: "Open Sans" /* trail */ !important;',
        '}',
        '.tight {',
        '  font-family: Poppins/*no-space*/!important;',
        '}',
      ].join('\n'))

      expect(result).toBe([
        '@charset "utf-8";',
        '@media screen {',
        '  .card:where(.active) {',
        '    color: red;',
        '    background: linear-gradient(135deg, #000, #fff);',
        '    font-family: /* lead */ Poppins, "Poppins fallback", sans-serif !important;',
        '  }',
        '}',
        '.title {',
        '  FONT-FAMILY: Open /* mid */ Sans, "Open Sans fallback" !important;',
        '}',
        '.spaced {',
        '  font-family /* comment */ : Poppins, "Poppins fallback";',
        '}',
        '.quote {',
        '  font-family: "Open Sans", "Open Sans fallback" /* trail */ !important;',
        '}',
        '.tight {',
        '  font-family: Poppins, "Poppins fallback"/*no-space*/!important;',
        '}',
      ].join('\n'))

      const calls = vi.mocked(parse).mock.calls
      expect(calls[0]?.[1]).toEqual(PARSE_OPTIONS)
      const valueParses = calls.filter(([, options]) => options?.context === 'value')
      expect(valueParses).toHaveLength(5)

      for (const filename of ['app.css', 'app.scss']) {
        expect(await transform('.spaced { font-family /* comment */ : Poppins; }', {}, filename))
          .toBe('.spaced { font-family /* comment */ : Poppins, "Poppins fallback"; }')
      }

      expect(await transform('.scss-comment { font-family // note\n : Poppins; }', {}, 'app.scss'))
        .toBe('.scss-comment { font-family // note\n : Poppins, "Poppins fallback"; }')
    })

    it('should handle comment-heavy inputs after `font-family` in linear time', async () => {
      expect(await transform(`.font-family${'/**/'.repeat(100)} { color: red; }`, {}, 'app.css')).toBeUndefined()
      expect(await transform(`/* ${'font-family/*'.repeat(2000)} end */ .x { color: red; }`, {}, 'app.css')).toBeUndefined()
    })

    it('should ignore declarations inside imported stylesheets while collecting nested @font-face rules', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'fontaine-imported-'))
      try {
        await writeFile(join(dir, 'page.css'), '@import "./missing.css";\n@page { font-family: Poppins; }\n')
        const entry = `@import "./page.css";\n/*${'.'.repeat(100)}*/`
        expect(await transform(entry, {}, join(dir, 'entry.css'))).toBeUndefined()

        await writeFile(join(dir, 'nested-face.scss'), '.theme { @font-face { font-family: Poppins; src: url("./poppins.woff2"); } }\n')
        const nestedResult = await transform('@import "./nested-face.scss";', {}, join(dir, 'app.scss'))
        expect(nestedResult).toContain('font-family: "Poppins fallback";')
      }
      finally {
        await rm(dir, { recursive: true, force: true })
      }
    })

    it('should ignore rules inside imported stylesheets while collecting nested imports', async () => {
      const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
      const result = await transform(`
        @import "./fixtures/with-comments.scss";
        .bar { font-family: Poppins; }
      `, {}, cssFilename)
      expect(result).toContain('font-family: "Poppins fallback"')
      expect(result).toContain('.bar { font-family: Poppins, "Poppins fallback"; }')
    })

    it('should handle malformed, empty, and non-absolute @import rules gracefully', async () => {
      const cssFilename = fileURLToPath(new URL('./test.css', import.meta.url))
      const result = await transform(`
        @import;
        @import ~broken~;
        @import "./fixtures/imported.css" screen and (min-width: 600px);
        @import "./fixtures/imported.css" supports(display: grid);
        .foo { font-family: Poppins; }
      `, {}, cssFilename)
      expect(result).toContain('font-family: Poppins, "Poppins fallback";')
      expect(result).not.toContain('@font-face')

      expect(await transform(`@import "./fixtures/imported.css"; .foo { font-family: Poppins; }`, {}, 'relative.css'))
        .toBe('@import "./fixtures/imported.css"; .foo { font-family: Poppins, "Poppins fallback"; }')
    })

    it('should extract imports from both Raw and pre-parsed AtrulePrelude ASTs', () => {
      const css = `
        @media screen { .a { color: red; } }
        @import "./a.css?v=1#top";
        @import url("./b.css") layer(base);
        @import "./c.css" screen and (max-width: 600px);
        @import "./d.css" supports(display: flex);
        @import ~broken~;
        @import;
      `
      const fromRaw = extractCssImports(parse(css, PARSE_OPTIONS))
      const fromParsed = extractCssImports(parse(css, { positions: true }))
      expect(fromRaw).toEqual(fromParsed)
      expect(fromRaw.map(i => i.specifier)).toEqual(['./a.css', './b.css'])
    })
  })
})

describe('blankLineComments', () => {
  it('should return the original string reference when there are no `//` sequences', () => {
    const css = `.foo { color: red; font-family: Poppins; }`
    expect(blankLineComments(css)).toBe(css)
  })

  it('should return the original string reference when `//` only appears in strings, comments, or url()', () => {
    const css = [
      '/* https://example.com/block.css */',
      '.foo {',
      '  background: url(https://example.com/a.png);',
      '  mask: URL(https://example.com/b.png);',
      '  content: "https://example.com";',
      '  --single: \'https://example.com\';',
      '}',
    ].join('\n')
    expect(blankLineComments(css)).toBe(css)
  })

  it('should blank SCSS line comments while preserving exact offsets', () => {
    const scss = '// header\n.foo {\n  grid-column: 1 / 2;\n  background: url(https://example.com/a.png); // inline\n  content: "a//b";\n}\n// trailing'
    const blanked = blankLineComments(scss)
    expect(blanked.length).toBe(scss.length)
    expect(blanked).toBe('         \n.foo {\n  grid-column: 1 / 2;\n  background: url(https://example.com/a.png);          \n  content: "a//b";\n}\n           ')
  })

  it('should tolerate unterminated strings, block comments, and url() containing `//`', () => {
    expect(blankLineComments(`.foo { content: 'https://unterminated`)).toBe(`.foo { content: 'https://unterminated`)
    expect(blankLineComments(`.foo {} /* https://unterminated`)).toBe(`.foo {} /* https://unterminated`)
    expect(blankLineComments(`.foo { background: url(https://unterminated`)).toBe(`.foo { background: url(https://unterminated`)
  })
})

async function transform(css: string, options: Partial<FontaineTransformOptions> = {}, filename = 'test.css') {
  const plugin = FontaineTransform.rollup({
    fallbacks: ['Arial', 'Segoe UI'],
    ...options,
  }) as RollupPlugin
  const result = await ((plugin.transform as any).handler)(css, filename)
  return result?.code.replace(/^ {6}/gm, '').trim()
}
