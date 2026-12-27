import type { Font } from '@capsizecss/unpack'
import type { Atrule, CssNode, Raw, Value } from 'css-tree'
import { generate, parse, walk } from 'css-tree'
import { char, charIn, createRegExp, oneOrMore } from 'magic-regexp'

export const PARSE_OPTIONS = {
  positions: true,
  parseRulePrelude: false,
  parseAtrulePrelude: false,
  parseValue: false,
} as const

// See: https://github.com/seek-oss/capsize/blob/master/packages/core/src/round.ts
function toPercentage(value: number, fractionDigits = 4) {
  const percentage = value * 100
  return `${+percentage.toFixed(fractionDigits)}%`
}

function toCSS(properties: Record<string, any>, indent = 2) {
  return Object.entries(properties)
    .map(([key, value]) => `${' '.repeat(indent)}${key}: ${value};`)
    .join('\n')
}

const QUOTES_RE = createRegExp(
  charIn('"\'').at.lineStart().or(charIn('"\'').at.lineEnd()),
  ['g'],
)

export const withoutQuotes = (str: string): string => str.trim().replace(QUOTES_RE, '')

const QUERY_OR_FRAGMENT_RE = createRegExp(
  charIn('?#').and(oneOrMore(char).optionally()).at.lineEnd(),
)

/** Removes any `?query` or `#fragment` suffix, which is not part of the file a URL points to. */
export function withoutQueryOrFragment(source: string): string {
  return source.replace(QUERY_OR_FRAGMENT_RE, '')
}

/**
 * Whether a CSS URL may be resolved relative to the stylesheet that declared it, as opposed to
 * the document root (`/font.woff2`) or an external location (`https:`, `//`, `data:`).
 *
 * Bare package specifiers and the webpack `~` convention are indistinguishable from
 * stylesheet-relative paths here, so callers should fall back to their own resolver when
 * resolving against the stylesheet finds nothing.
 */
export function isStylesheetRelative(source: string): boolean {
  return !source.startsWith('/') && !URL.canParse(source)
}

// https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_cascade/Value_processing#css-wide_keywords
export const cssWideKeywords: Set<string> = new Set([
  'inherit',
  'initial',
  'revert',
  'revert-layer',
  'unset',
])

// https://developer.mozilla.org/en-US/docs/Web/CSS/font-family
export const genericCSSFamilies: Set<string> = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
])

// A generic is resolved by the user agent and is never an installed family, so `local()` needs
// the concrete families each generic resolves to across common platforms.
const genericFamilyLocals: Record<string, string[]> = {
  'serif': [
    'Times New Roman',
    'Tinos',
    'Liberation Serif',
    'DejaVu Serif',
    'Times',
  ],
  'sans-serif': [
    'Arial',
    'Arimo',
    'Liberation Sans',
    'DejaVu Sans',
    'Helvetica',
  ],
  'monospace': [
    'Courier New',
    'Cousine',
    'Liberation Mono',
    'DejaVu Sans Mono',
    'Menlo',
  ],
  'system-ui': [
    'Segoe UI',
    'Roboto',
    'Helvetica Neue',
    'Cantarell',
    'Ubuntu',
    'Noto Sans',
  ],
  'cursive': [
    'Comic Sans MS',
    'Apple Chancery',
    'Segoe Script',
    'URW Chancery L',
  ],
  'fantasy': ['Impact', 'Papyrus', 'Luminari'],
}
genericFamilyLocals['ui-serif'] = genericFamilyLocals.serif!
genericFamilyLocals['ui-sans-serif'] = genericFamilyLocals['sans-serif']!
genericFamilyLocals['ui-monospace'] = genericFamilyLocals.monospace!
genericFamilyLocals['ui-rounded'] = genericFamilyLocals['system-ui']!

export const fontProperties: Set<string> = new Set(['font-weight', 'font-style', 'font-stretch'])

export interface FontProperties {
  'font-weight'?: string
  'font-style'?: string
  'font-stretch'?: string
}

export interface ParsedFontFace {
  index: number
  family: string
  source?: string
  properties: FontProperties
}

export function parseCssValue(value: Value | Raw | string, positions = false): Value | undefined {
  let raw: string
  let offset: number | undefined
  if (typeof value === 'string') {
    raw = value
  }
  else {
    if (value.type === 'Value')
      return value
    raw = value.value
    offset = value.loc?.start.offset
  }
  try {
    return parse(raw, positions
      ? { context: 'value', positions: true, offset }
      : { context: 'value' }) as Value
  }
  catch {
    return undefined
  }
}

export function extractSrcUrls(value: Value): string[] {
  const sources: string[] = []
  walk(value, {
    visit: 'Url',
    enter(urlNode) {
      const source = withoutQuotes(urlNode.value)
      if (source) {
        sources.push(source)
      }
    },
  })
  return sources
}

/**
 * Extracts the first family name from a `font-family` value.
 *
 * An unquoted family name may span several identifiers, like `Open Sans`, so
 * consecutive identifiers up to the first comma are joined with a space.
 *
 * @param value - The `font-family` declaration value
 * @param skip - Returns `true` for identifiers that are not part of a family name
 * @returns The family name and the offset where it ends, or `undefined` if there is none
 */
export function extractFontFamily(value: Value, skip: (name: string) => boolean): { family: string, end: number } | undefined {
  const names: string[] = []
  let end = 0
  for (const child of value.children) {
    if (child.type === 'String') {
      return {
        family: withoutQuotes(child.value),
        end: child.loc?.end.offset ?? 0,
      }
    }
    if (child.type === 'Identifier' && !skip(child.name)) {
      names.push(child.name)
      end = child.loc?.end.offset ?? 0
    }
    else if (names.length && child.type === 'Operator' && child.value === ',') {
      break
    }
  }
  return names.length
    ? {
        family: names.join(' '),
        end,
      }
    : undefined
}

export function parseFontFaceRule(node: Atrule): Array<ParsedFontFace> {
  if (!node.block)
    return []

  let family: string | undefined
  const sources: string[] = []
  const properties: FontProperties = {}

  for (const declaration of node.block.children) {
    if (declaration.type !== 'Declaration')
      continue

    const prop = declaration.property.toLowerCase()
    if (prop === 'font-family') {
      const value = parseCssValue(declaration.value)
      const result = value && extractFontFamily(value, name => genericCSSFamilies.has(name.toLowerCase()))
      if (result)
        family = result.family
    }
    else if (fontProperties.has(prop)) {
      const value = parseCssValue(declaration.value)
      if (value) {
        let propValue = ''
        for (const child of value.children) {
          propValue += (propValue ? ' ' : '') + generate(child)
        }
        if (propValue)
          properties[prop as keyof FontProperties] = propValue
      }
    }
    else if (prop === 'src') {
      const value = parseCssValue(declaration.value)
      if (value)
        sources.push(...extractSrcUrls(value))
    }
  }

  if (!family)
    return []

  const index = node.loc!.start.offset
  if (!sources.length) {
    return [
      { index, family, properties },
    ]
  }

  return sources.map(source => ({
    index,
    family,
    source,
    properties,
  }))
}

/**
 * Extracts font family and source information from a CSS @font-face rule using css-tree.
 *
 * @param {string} css - The CSS containing @font-face rules
 * @returns Array<{ family?: string, source?: string }> - Array of objects with font family and source information
 */
export function parseFontFace(css: string | CssNode): Array<ParsedFontFace> {
  if (typeof css === 'string' && !/@font-face/i.test(css))
    return []

  const families: Array<ParsedFontFace> = []
  const ast = typeof css === 'string'
    ? parse(css, PARSE_OPTIONS)
    : css

  walk(ast, {
    visit: 'Atrule',
    enter(node) {
      if (node.name.toLowerCase() !== 'font-face')
        return
      families.push(...parseFontFaceRule(node))
    },
  })

  return families
}

/**
 * Generates a fallback name based on the first font family specified in the input string.
 * @param {string} name - The full font family string.
 * @returns {string} - The fallback font name.
 */
export function generateFallbackName(name: string) {
  const firstFamily = withoutQuotes(name.split(',').shift()!)
  return `${firstFamily} fallback`
}

interface FallbackOptions {
  /**
   * The name of the fallback font.
   */
  name: string

  /**
   * The fallback font family name.
   */
  font: string

  /**
   * Metrics for fallback face calculations.
   * @optional
   */
  metrics?: FontFaceMetrics

  /**
   * Use the bold face of the fallback font, sized with `metrics.bold` where it is set.
   * Defaults to `true` for a `font-weight` of 600 and above if `metrics.bold` is set.
   * @optional
   */
  bold?: boolean

  /**
   * Additional properties that may be included dynamically
   */
  [key: string]: any
}

export type FontFaceMetrics = Pick<
  Font,
  'ascent' | 'descent' | 'lineGap' | 'unitsPerEm' | 'xWidthAvg'
> & Partial<Pick<Font, 'fullName' | 'postscriptName'>> & {
  category?: string
  /** The bold face of the family. */
  bold?: Pick<Font, 'xWidthAvg'> & Partial<Pick<Font, 'fullName' | 'postscriptName'>>
}

/**
 * Generates a CSS `@font-face' declaration for a font, taking fallback and resizing into account.
 * @param {FontFaceMetrics} metrics - The metrics of the preferred font. See {@link FontFaceMetrics}.
 * @param {FallbackOptions} fallback - The fallback options, including name, font and optional metrics. See {@link FallbackOptions}.
 * @returns {string} - The full `@font-face` CSS declaration.
 */
export function generateFontFace(metrics: FontFaceMetrics, fallback: FallbackOptions) {
  const { name: fallbackName, font: fallbackFontName, metrics: fallbackMetrics, bold: explicitBold, ...properties } = fallback
  const weight = properties['font-weight']
  // Browsers render weights of 600 and above with the bold face of a regular/bold family.
  const inferredBold = explicitBold === undefined && !!fallbackMetrics?.bold && (weight === 'bold' || Number.parseFloat(weight) >= 600)
  const bold = explicitBold ?? inferredBold

  // Credits to: https://github.com/seek-oss/capsize/blob/master/packages/core/src/createFontStack.ts

  // Calculate size adjust
  const preferredFontXAvgRatio = ((inferredBold && metrics.bold) || metrics).xWidthAvg / metrics.unitsPerEm
  const fallbackFontXAvgRatio = fallbackMetrics
    ? ((bold && fallbackMetrics.bold) || fallbackMetrics).xWidthAvg / fallbackMetrics.unitsPerEm
    : 1

  // Emoji glyphs fill the em box, so matching x-width would shrink them.
  const sizeAdjust = fallbackMetrics && preferredFontXAvgRatio && fallbackFontXAvgRatio && !/emoji/i.test(fallbackFontName)
    ? preferredFontXAvgRatio / fallbackFontXAvgRatio
    : 1

  const adjustedEmSquare = metrics.unitsPerEm * sizeAdjust

  // Calculate metric overrides for preferred font
  const ascentOverride = metrics.ascent / adjustedEmSquare
  const descentOverride = Math.abs(metrics.descent) / adjustedEmSquare
  const lineGapOverride = metrics.lineGap / adjustedEmSquare

  const declaration = {
    'font-family': JSON.stringify(fallbackName),
    'src': renderLocalSrc(fallbackFontName, bold ? fallbackMetrics?.bold : fallbackMetrics, bold ? 'Bold' : 'Regular'),
    'size-adjust': toPercentage(sizeAdjust),
    'ascent-override': toPercentage(ascentOverride),
    'descent-override': toPercentage(descentOverride),
    'line-gap-override': toPercentage(lineGapOverride),
    ...properties,
  }

  return `@font-face {\n${toCSS(declaration)}\n}\n`
}

// `local()` matches full and PostScript names, which often carry a `Regular` suffix.
function renderLocalSrc(font: string, metrics: Pick<FontFaceMetrics, 'fullName' | 'postscriptName'> | undefined, style: 'Regular' | 'Bold') {
  const family = withoutQuotes(font)
  const families = genericFamilyLocals[family.toLowerCase()] || [family]
  const names = new Set(families.flatMap(family => [
    ...style === 'Regular'
      ? [family]
      : [],
    `${family} ${style}`,
    `${family.replace(/\s+/g, '')}-${style}`,
  ]))
  for (const name of [metrics?.fullName, metrics?.postscriptName]) {
    if (name)
      names.add(name)
  }
  return [...names].map(local => `local(${JSON.stringify(local)})`).join(', ')
}
