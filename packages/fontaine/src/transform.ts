import type { Atrule, CssNode, List, StyleSheet } from 'css-tree'
import type { ParsedFontFace } from './css'
import type { FontCategory } from './fallbacks'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse, walk } from 'css-tree'
import { anyOf, char, createRegExp, exactly, oneOrMore } from 'magic-regexp'
import MagicString from 'magic-string'
import { createUnplugin } from 'unplugin'
import { cssWideKeywords, extractFontFamily, generateFallbackName, generateFontFace, genericCSSFamilies, isBoldFontWeight, PARSE_OPTIONS, parseCssValue, parseFontFaceRule, withoutQueryOrFragment, withoutQuotes } from './css'
import { resolveCategoryFallbacks } from './fallbacks'
import { getMetricsForFamily, readMetricsForSource } from './metrics'

export interface FontaineTransformOptions {
  /**
   * Configuration options for the CSS transformation.
   * @optional
   */
  css?: {
    /**
     * Holds the current value of the CSS being transformed.
     * @optional
     */
    value?: string
  }

  /**
   * Font family fallbacks to use.
   * Can be an array of fallback font family names to use for all fonts,
   * or an object where keys are font family names and values are arrays of fallback font families.
   */
  fallbacks: string[] | Record<string, string[]>

  /**
   * Category-specific fallback font stacks.
   * When a font's category is detected (serif, sans-serif, monospace, etc.),
   * these fallbacks will be used if no explicit per-family override is provided.
   * @optional
   */
  categoryFallbacks?: Partial<Record<FontCategory, string[]>>

  /**
   * Function to resolve a font `src` value declared in a stylesheet to the font file it
   * refers to, as either a URL or an absolute path on disk.
   * @optional
   */
  resolvePath?: (path: string) => string | URL

  /**
   * A function to determine whether to skip font face generation for a given fallback name.
   * @optional
   */
  skipFontFaceGeneration?: (fallbackName: string) => boolean

  /**
   * Function to generate an unquoted font family name to use as a fallback.
   * This should return a valid CSS font family name and should not include quotes.
   * @optional
   */
  fallbackName?: (name: string) => string
  /** @deprecated use fallbackName */
  overrideName?: (name: string) => string

  /**
   * Specifies whether to create a source map for the transformation.
   * @optional
   */
  sourcemap?: boolean
}

const supportedExtensions = ['woff2', 'woff', 'ttf']

const CSS_RE = createRegExp(
  exactly('.')
    .and(anyOf('sass', 'css', 'scss'))
    // Match query strings
    .and(exactly('?').and(oneOrMore(char)).optionally())
    .at.lineEnd(),
)

const RELATIVE_RE = createRegExp(
  exactly('.').or('..').and(anyOf('/', '\\')).at.lineStart(),
)

interface CssImport {
  specifier: string
  end: number
}

const RELEVANT_CSS_RE = /@font-face|@import|(?:^|[^\w-])font-family(?:[^\w-]|$)/i
const IMPORTED_CSS_RE = /@font-face|@import/i

const SCSS_RE = createRegExp(
  exactly('.')
    .and(anyOf('sass', 'scss'))
    .and(exactly('?').and(oneOrMore(char)).optionally())
    .at.lineEnd(),
)

/**
 * Replaces `//` line comments with spaces, preserving offsets.
 *
 * css-tree has no SCSS mode and bails on the first `//` comment, parsing the
 * remainder of the file as a single `Raw` node, which hides every at-rule that
 * follows it.
 */
export function blankLineComments(code: string): string {
  if (!code.includes('//'))
    return code

  let result = ''
  let lastIndex = 0
  let index = 0

  while (index < code.length) {
    const char = code[index]!

    if (char === '"' || char === '\'') {
      const end = code.indexOf(char, index + 1)
      index = end === -1
        ? code.length
        : end + 1
      continue
    }

    if (char === '/') {
      const next = code[index + 1]
      if (next === '*') {
        const end = code.indexOf('*/', index + 2)
        index = end === -1
          ? code.length
          : end + 2
        continue
      }

      if (next === '/') {
        const newline = code.indexOf('\n', index + 2)
        const stop = newline === -1
          ? code.length
          : newline
        result += code.slice(lastIndex, index) + ' '.repeat(stop - index)
        index = stop
        lastIndex = stop
        continue
      }
    }

    // `url(...)` is unquoted, so its `//` must not be treated as a comment
    if (
      (char === 'u' || char === 'U')
      && (code[index + 1] === 'r' || code[index + 1] === 'R')
      && (code[index + 2] === 'l' || code[index + 2] === 'L')
      && code[index + 3] === '('
    ) {
      const end = code.indexOf(')', index + 4)
      index = end === -1
        ? code.length
        : end + 1
      continue
    }

    index++
  }

  if (lastIndex === 0)
    return code

  return lastIndex < code.length
    ? result + code.slice(lastIndex)
    : result
}

function extractCssImport(node: Atrule): CssImport | undefined {
  if (node.name.toLowerCase() !== 'import' || !node.prelude)
    return

  let prelude = node.prelude
  if (prelude.type === 'Raw') {
    try {
      const parsed = parse(prelude.value, { context: 'atrulePrelude', atrule: 'import' })
      /* v8 ignore next 2 -- `atrulePrelude` context always yields an AtrulePrelude node or throws */
      if (parsed.type !== 'AtrulePrelude')
        return
      prelude = parsed
    }
    catch {
      return
    }
  }

  let specifier: string | undefined
  let conditional = false
  for (const child of prelude.children) {
    if (child.type === 'String' || child.type === 'Url') {
      specifier ||= withoutQuotes(child.value)
    }
    else if (child.type === 'MediaQueryList' || (child.type === 'Function' && child.name.toLowerCase() === 'supports')) {
      // Fallback rules generated from a conditionally-imported file would
      // apply unconditionally, so skip media- and supports-gated imports.
      conditional = true
    }
  }

  if (specifier && !conditional && !specifier.startsWith('http:') && !specifier.startsWith('https:') && !specifier.startsWith('data:')) {
    return {
      specifier: specifier.replace(/[?#].*$/, ''),
      end: node.loc!.end.offset,
    }
  }
}

export function extractCssImports(ast: CssNode): CssImport[] {
  const imports: CssImport[] = []
  walk(ast, {
    visit: 'Atrule',
    enter(node) {
      const cssImport = extractCssImport(node)
      if (cssImport)
        imports.push(cssImport)
    },
  })
  return imports
}

function resolveCssImport(specifier: string, importer: string): string | undefined {
  try {
    if (RELATIVE_RE.test(specifier) || isAbsolute(specifier))
      return fileURLToPath(new URL(specifier, pathToFileURL(importer)))
    // `~` prefixes a bare specifier in the webpack/sass-loader convention
    return createRequire(importer).resolve(specifier.replace(/^~/, ''))
  }
  catch {
    return undefined
  }
}

/**
 * Transforms CSS files to include font fallbacks.
 *
 * @param options - The transformation options. See {@link FontaineTransformOptions}.
 * @returns The unplugin instance.
 */
export const FontaineTransform: ReturnType<typeof createUnplugin<FontaineTransformOptions>> = createUnplugin((options: FontaineTransformOptions) => {
  const cssContext = (options.css = options.css || {})
  cssContext.value = ''
  const fallbackName = options.fallbackName || options.overrideName || generateFallbackName

  const skipFontFaceGeneration = options.skipFontFaceGeneration || (() => false)

  return {
    name: 'fontaine-transform',
    enforce: 'pre',
    transform: {
      filter: {
        id: [CSS_RE],
        code: [RELEVANT_CSS_RE],
      },
      async handler(code, id) {
        let s: MagicString | undefined
        const inserted = new Set<string>()

        const ast = parse(SCSS_RE.test(id)
          ? blankLineComments(code)
          : code, PARSE_OPTIONS) as StyleSheet

        const fontFaces: Array<ParsedFontFace & { importer: string, prefix: string }> = []
        const imports: CssImport[] = []
        const queue: Array<{ specifier: string, importer: string }> = []
        const collectImports = isAbsolute(id)

        function visitChildren(
          children: List<CssNode>,
          importer: string,
          insertionIndex?: number,
        ) {
          for (const child of children) {
            switch (child.type) {
              case 'Atrule': {
                const name = child.name.toLowerCase()
                if (name === 'font-face') {
                  for (const face of parseFontFaceRule(child)) {
                    fontFaces.push(insertionIndex === undefined
                      ? { ...face, importer, prefix: '' }
                      : {
                          ...face,
                          index: insertionIndex,
                          importer,
                          prefix: '\n',
                        })
                  }
                }
                else if (name === 'import') {
                  if (insertionIndex !== undefined || collectImports) {
                    const cssImport = extractCssImport(child)
                    if (cssImport) {
                      if (insertionIndex === undefined)
                        imports.push(cssImport)
                      else
                        queue.push({ specifier: cssImport.specifier, importer })
                    }
                  }
                }
                else if (child.block) {
                  visitChildren(child.block.children, importer, insertionIndex)
                }
                break
              }
              case 'Rule': {
                visitChildren(child.block.children, importer, insertionIndex)
                break
              }
              case 'Declaration': {
                if (insertionIndex !== undefined)
                  break
                if (child.property === 'font-family' || (child.property.length === 11 && child.property.toLowerCase() === 'font-family')) {
                  const value = parseCssValue(child.value, true)
                  if (value) {
                    const result = extractFontFamily(value, name => cssWideKeywords.has(name.toLowerCase()))
                    if (result && !genericCSSFamilies.has(result.family.toLowerCase())) {
                      s ??= new MagicString(code)
                      s.appendRight(result.end, `, "${fallbackName(result.family)}"`)
                    }
                  }
                }
                break
              }
            }
          }
        }

        visitChildren(ast.children, id)

        if (imports.length) {
          const insertionIndex = Math.max(...imports.map(i => i.end))
          const seen = new Set([id])
          for (const { specifier } of imports)
            queue.push({ specifier, importer: id })

          while (queue.length) {
            const { specifier, importer } = queue.shift()!
            const resolved = resolveCssImport(specifier, importer)
            if (!resolved || seen.has(resolved) || !CSS_RE.test(resolved))
              continue
            seen.add(resolved)

            const importedCss = await readFile(resolved, 'utf-8').catch(() => null)
            if (importedCss === null || !IMPORTED_CSS_RE.test(importedCss))
              continue

            const importedAst = parse(SCSS_RE.test(resolved)
              ? blankLineComments(importedCss)
              : importedCss, PARSE_OPTIONS) as StyleSheet

            visitChildren(importedAst.children, resolved, insertionIndex)
          }
        }

        for (const { family, source: rawSource, index, properties, importer, prefix } of fontFaces) {
          const source = rawSource && withoutQueryOrFragment(rawSource)
          if (!supportedExtensions.some(e => source?.endsWith(e)))
            continue
          if (skipFontFaceGeneration(fallbackName(family)))
            continue

          const metrics = (await getMetricsForFamily(family)) || (source && (await readMetricsForSource(source, importer, options.resolvePath).catch(() => null)))

          /* v8 ignore next 2 */
          if (!metrics)
            continue

          const familyFallbacks = resolveCategoryFallbacks({
            fontFamily: family,
            fallbacks: options.fallbacks,
            metrics,
            categoryFallbacks: options.categoryFallbacks,
          })

          // Iterate backwards: Browsers will use the last working font-face in the stylesheet
          for (let i = familyFallbacks.length - 1; i >= 0; i--) {
            const fallback = familyFallbacks[i]!
            const fallbackMetrics = await getMetricsForFamily(fallback)

            if (!fallbackMetrics)
              continue

            const fontFace = generateFontFace(metrics, {
              name: fallbackName(family),
              font: fallback,
              metrics: fallbackMetrics,
              bold: isBoldFontWeight(properties['font-weight']),
              ...properties,
            })
            const key = `${index}:${fontFace}`
            if (inserted.has(key))
              continue
            inserted.add(key)

            cssContext.value += fontFace
            s ??= new MagicString(code)
            s.appendLeft(index, prefix + fontFace)
          }
        }

        if (s?.hasChanged()) {
          return {
            code: s.toString(),
            /* v8 ignore next 3 */
            map: options.sourcemap
              ? s.generateMap({ source: id, includeContent: true })
              : undefined,
          }
        }
      },
    },
  }
})
