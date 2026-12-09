import type { CssNode, Declaration, List, Raw, StyleSheet } from 'css-tree'
import type { transform as lightningCSSTransform, TransformOptions as LightningCSSTransformOptions } from 'lightningcss'
import type { FontFaceData, RemoteFontSource } from 'unifont'
import type { GenericCSSFamily } from './css/parse'
import type { FontFallbackOptions } from './css/render'
import type { Awaitable, FallbackInstance, NormalizedFontFaceData } from './types'
import { Buffer } from 'node:buffer'
import { dirname } from 'node:path/posix'
import { parse } from 'css-tree'

import MagicString from 'magic-string'
import { extractEndOfFirstFamily, extractFontFamilies, extractGeneric } from './css/parse'
import { generateFontFace, generateFontFallbacks, relativiseFontSources } from './css/render'
import { logger } from './logger'
import { coversBasicLatin } from './preload'
import { mergeUnicodeRanges } from './subset'

export interface FontFaceResolution {
  fonts?: NormalizedFontFaceData[]
  fallbacks?: string[]
  /** Instances of a variable font to generate fallback metric faces for. Defaults to its bold weight. */
  fallbackInstances?: FallbackInstance[]
  /**
   * Emit only the fallback metric faces, not the primary `@font-face`, and register
   * no preloads (so `selectFontsToPreload` is not called for this family). For
   * families whose `@font-face` and preload hints are emitted elsewhere, such as a
   * global stylesheet, but whose usage sites should still be rewritten to include
   * metric-override fallbacks.
   *
   * `fonts` must still be provided, as fallback metrics are derived from it.
   */
  fallbacksOnly?: boolean
}

export interface FontFamilyInjectionPluginOptions extends FontFallbackOptions {
  lightningcssOptions?: Partial<LightningCSSTransformOptions<any>>
  resolveFontFace: (fontFamily: string, fallbackOptions?: { fallbacks: string[], generic?: GenericCSSFamily }) => Awaitable<undefined | FontFaceResolution>
  dev: boolean
  processCSSVariables?: boolean | 'font-prefixed-only' | (string & {})
  selectFontsToPreload?: (fontFamily: string, fonts: FontFaceData[]) => FontFaceData[]
  fontsToPreload: Map<string, Set<string>>
  /**
   * Families declared `global`, whose `@font-face` the host emits itself. Their usage sites
   * receive only metric-override fallbacks, as with `fallbacksOnly`, even where the host's
   * `@font-face` for the family is bundled into the stylesheet being transformed.
   */
  globalFamilies?: Set<string>
  /**
   * Called once per stylesheet with every font family it uses, whether or not they resolved.
   * The list replaces any reported earlier for the same stylesheet.
   */
  exposeUsage?: (id: string, usages: FontFamilyUsage[]) => void
}

/** A font family used by a stylesheet, or declared `global`. */
export interface FontFamilyUsage {
  fontFamily: string
  /** Whether `@font-face` declarations were generated for the family. */
  resolved: boolean
  /** Families that metric-override fallbacks were generated for. */
  fallbacks: string[]
  /** URLs of the faces preloaded for this usage. */
  preloads: string[]
}

/**
 * For each face in `fonts`, pick the face to measure variable font instances from.
 * Faces that declare the same axis ranges are files of one variable font, of which an upright
 * one covering Basic Latin holds the most representative glyphs.
 */
function resolveMeasuredFaces(fonts: NormalizedFontFaceData[]): NormalizedFontFaceData[] {
  const ranks: number[] = []
  const keys: string[] = []
  const bestByAxes = new Map<string, { face: NormalizedFontFaceData, rank: number }>()

  for (let i = 0; i < fonts.length; i++) {
    const face = fonts[i]!
    // A manually configured `unicode-range` may be a single comma-separated string.
    const rank = (coversBasicLatin({
      ...face,
      unicodeRange: face.unicodeRange?.flatMap(range => range.split(',')),
    })
      ? 0
      : 2) + (!face.style || face.style === 'normal'
      ? 0
      : 1)
    const stretch = face.stretch === undefined
      ? '\0'
      : face.stretch
    const key = `${String(face.weight)}\0${stretch}`
    ranks[i] = rank
    keys[i] = key
    const current = bestByAxes.get(key)
    if (!current || rank < current.rank) {
      bestByAxes.set(key, { face, rank })
    }
  }

  return fonts.map((face, i) => {
    const best = bestByAxes.get(keys[i]!)!
    return best.rank < ranks[i]!
      ? best.face
      : face
  })
}

export const FONT_PROPERTY_RE: RegExp = /(?:^|[^\w-])font(?:-family)?\s*(?:\/\*[^*]*(?:\*+[^/*][^*]*)*\*+\/\s*)*:/i

function isFontFamilyProperty(property: string): boolean {
  return property === 'font-family' || (property.length === 11 && property.toLowerCase() === 'font-family')
}

function isFontProperty(property: string): boolean {
  return isFontFamilyProperty(property) || property === 'font' || (property.length === 4 && property.toLowerCase() === 'font')
}

function mayContainFontDeclaration(
  code: string,
  processCSSVariables: FontFamilyInjectionPluginOptions['processCSSVariables'],
): boolean {
  if (FONT_PROPERTY_RE.test(code)) {
    return true
  }
  if (!processCSSVariables) {
    return false
  }
  if (processCSSVariables === 'font-prefixed-only') {
    return code.includes('--font') || code.includes('-font-family')
  }
  if (processCSSVariables === true) {
    return code.includes('--')
  }
  return code.includes(`--${processCSSVariables}-`)
}

function shouldSkipDeclaration(
  property: string,
  processCSSVariables: FontFamilyInjectionPluginOptions['processCSSVariables'],
  atRuleName?: string,
): boolean {
  if (atRuleName === 'font-face')
    return true
  if (isFontProperty(property))
    return false
  if (!processCSSVariables)
    return true
  if (processCSSVariables === 'font-prefixed-only')
    return !property.startsWith('--font') && !(property.startsWith('--') && property.endsWith('-font-family'))
  if (processCSSVariables === true)
    return !property.startsWith('--')
  return !property.startsWith(`--${processCSSVariables}-`)
}

let minifier: Promise<typeof lightningCSSTransform | undefined> | undefined

/**
 * `lightningcss` is an optional peer dependency whose native binary is several megabytes,
 * so it is resolved lazily and generated CSS is left unminified when it is absent.
 */
function loadMinifier() {
  minifier ??= import('lightningcss').then(module => module.transform, () => {
    logger.warn('Minifying generated `@font-face` rules requires the `lightningcss` package. Install it as a dependency of your project to enable minification.')
    return undefined
  })
  return minifier
}

/**
 * Minify a generated `@font-face` block for output, or leave it readable in dev. `id` is
 * the file the declaration will be written into, and is used for diagnostics only.
 */
export async function renderDeclaration(declaration: string, id: string, options: Pick<FontFamilyInjectionPluginOptions, 'dev' | 'lightningcssOptions'>): Promise<string> {
  if (options.dev) {
    return `${declaration}\n`
  }

  const lightningCSSTransform = await loadMinifier()
  if (!lightningCSSTransform) {
    return declaration
  }

  try {
    return lightningCSSTransform({
      filename: id,
      code: Buffer.from(declaration),
      minify: true,
      sourceMap: false,
      ...options.lightningcssOptions,
    }).code.toString()
  }
  catch (error) {
    logger.warn(`Could not minify generated \`@font-face\` in \`${id}\`. Falling back to unminified CSS.`, error)
    return declaration
  }
}

// Only at-rule names and declarations are read, so selectors, at-rule preludes and values
// are left unparsed. Font declaration values are parsed on demand by `./css/parse`.
const PARSE_OPTIONS = {
  positions: true,
  parseRulePrelude: false,
  parseAtrulePrelude: false,
  parseValue: false,
}

export async function transformCSS(options: FontFamilyInjectionPluginOptions, code: string, id: string, opts: { relative?: boolean } = {}): Promise<MagicString> {
  const s = new MagicString(code)
  if (!mayContainFontDeclaration(code, options.processCSSVariables)) {
    options.exposeUsage?.(id, [])
    return s
  }

  const ast = parse(code, PARSE_OPTIONS) as StyleSheet

  const injectedDeclarations = new Set<string>()
  let safeInsertionIndex = 0

  const usages: FontFamilyUsage[] = []
  const existingFontFamilies = new Set<string>()
  const candidates: Array<{ node: Declaration, parentOffset: number }> = []

  function visitRaw(raw: Raw, parentOffset: number) {
    if (!raw.value.includes('{')) {
      return
    }
    const nestedRaw = parse(raw.value, PARSE_OPTIONS) as StyleSheet
    if (!nestedRaw.children.some(child => child.type === 'Rule')) {
      return
    }
    visitChildren(nestedRaw.children, parentOffset + raw.loc!.start.offset, false)
  }

  function visitChildren(
    children: List<CssNode>,
    parentOffset: number,
    isTopLevel: boolean,
    atRuleName?: string,
  ) {
    for (const child of children) {
      switch (child.type) {
        case 'Atrule': {
          const name = child.name.toLowerCase()
          if (
            isTopLevel
            && (name === 'charset' || name === 'import' || name === 'namespace' || (name === 'layer' && child.prelude))
          ) {
            safeInsertionIndex = Math.max(safeInsertionIndex, child.loc!.end.offset)
          }
          if (child.block) {
            visitChildren(child.block.children, parentOffset, isTopLevel, name)
          }
          break
        }
        case 'Rule': {
          if (child.block) {
            visitChildren(child.block.children, parentOffset, isTopLevel, atRuleName)
          }
          break
        }
        case 'Declaration': {
          if (atRuleName === 'font-face' && isFontFamilyProperty(child.property)) {
            for (const family of extractFontFamilies(child)) {
              existingFontFamilies.add(family)
            }
          }
          else if (!shouldSkipDeclaration(child.property, options.processCSSVariables, atRuleName)) {
            candidates.push({ node: child, parentOffset })
          }
          // Process nested CSS until `css-tree` supports it: https://github.com/csstree/csstree/issues/268#issuecomment-2417963908
          if (child.value.type === 'Raw') {
            visitRaw(child.value, parentOffset)
          }
          break
        }
        case 'Raw': {
          visitRaw(child, parentOffset)
          break
        }
      }
    }
  }

  visitChildren(ast.children, 0, true)

  const groupedUsages = new Map<string, {
    fontFamily: string
    generic?: GenericCSSFamily
    fallbacks: string[]
    indices: number[]
  }>()

  for (const { node, parentOffset } of candidates) {
    // Only the first font-family gets an @font-face. A family declared after the generic family
    // only covers the characters it lacks, so it cannot be promoted ahead of it.
    const [fontFamily, ...fallbacks] = extractFontFamilies(node, { untilGeneric: true })
    if (!fontFamily || fallbacks.some(f => f.startsWith(`${fontFamily} Fallback: `))) {
      continue
    }
    if (!existingFontFamilies.has(fontFamily) || options.globalFamilies?.has(fontFamily)) {
      const generic = extractGeneric(node)
      const index = extractEndOfFirstFamily(node)! + parentOffset
      const key = JSON.stringify([fontFamily, generic ?? null, fallbacks])
      const existing = groupedUsages.get(key)
      if (existing) {
        existing.indices.push(index)
      }
      else {
        groupedUsages.set(key, {
          fontFamily,
          generic,
          fallbacks,
          indices: [index],
        })
      }
    }
  }

  async function addFontFaceDeclaration(fontFamily: string, fallbackOptions: {
    generic?: GenericCSSFamily
    fallbacks: string[]
    indices: number[]
  }) {
    const result = await options.resolveFontFace(fontFamily, {
      generic: fallbackOptions.generic,
      fallbacks: fallbackOptions.fallbacks,
    }) || {}

    if (!result.fonts || result.fonts.length === 0) {
      usages.push({
        fontFamily,
        resolved: false,
        fallbacks: [],
        preloads: [],
      })
      return
    }

    const fallbackMap = result.fallbacks?.map(f => ({ font: f, name: `${fontFamily} Fallback: ${f}` })) || []
    const missingFallbacks = fallbackMap.filter(fallback => !existingFontFamilies.has(fallback.name))
    let insertFontFamilies = false
    const fallbacksOnly = result.fallbacksOnly || options.globalFamilies?.has(fontFamily)

    result.fonts.sort((a, b) => (a.meta?.priority || 0) - (b.meta?.priority || 0))
    const fontsToPreload = fallbacksOnly
      ? []
      : (options.selectFontsToPreload?.(fontFamily, result.fonts) ?? [])
    const preloads: string[] = []
    for (const font of fontsToPreload) {
      const fontToPreload = font.src.find((s): s is RemoteFontSource => 'url' in s)?.url
      if (fontToPreload) {
        const urls = options.fontsToPreload.get(id) || new Set()
        options.fontsToPreload.set(id, urls.add(fontToPreload))
        preloads.push(fontToPreload)
      }
    }

    // reverse order by priority since last rule with overlapping unicode-range wins
    // https://www.w3.org/TR/css-fonts-4/#composite-fonts
    result.fonts.sort((a, b) => -((a.meta?.priority || 0) - (b.meta?.priority || 0)))

    const pendingDeclarations: string[] = []
    const unicodeRange = mergeUnicodeRanges(result.fonts)
    const measuredFaces = fallbackMap.length
      ? resolveMeasuredFaces(result.fonts)
      : undefined

    for (let i = 0; i < result.fonts.length; i++) {
      const font = result.fonts[i]!
      const fallbackFaceOptions = {
        readMetrics: options.readMetrics,
        readVariationWidths: options.readVariationWidths,
        instances: result.fallbackInstances,
        measure: measuredFaces?.[i],
      }
      const fallbackDeclarations = await generateFontFallbacks(fontFamily, { ...font, unicodeRange }, fallbackMap, fallbackFaceOptions)
      const missingFallbackDeclarations = missingFallbacks.length === fallbackMap.length
        ? fallbackDeclarations
        : await generateFontFallbacks(fontFamily, { ...font, unicodeRange }, missingFallbacks, fallbackFaceOptions)
      const declarations = fallbacksOnly
        ? missingFallbackDeclarations
        : [
            generateFontFace(fontFamily, opts.relative
              ? relativiseFontSources(font, dirname(id).replace(/^\/?/, '/'))
              : font),
            ...missingFallbackDeclarations,
          ]

      for (const declaration of declarations) {
        if (!injectedDeclarations.has(declaration)) {
          injectedDeclarations.add(declaration)
          pendingDeclarations.push(declaration)
        }
      }

      // Add font family names for generated fallbacks
      if (fallbackDeclarations.length) {
        insertFontFamilies = true
      }
    }

    usages.push({
      fontFamily,
      resolved: true,
      fallbacks: insertFontFamilies
        ? fallbackMap.map(f => f.font)
        : [],
      preloads,
    })

    const prefaces = await Promise.all(pendingDeclarations.map(declaration => renderDeclaration(declaration, id, options)))

    if (prefaces.length) {
      if (safeInsertionIndex > 0) {
        // Add a newline before font-face declarations when inserting after at-rules
        s.appendLeft(safeInsertionIndex, `\n${prefaces.join('')}`)
      }
      else {
        s.prepend(prefaces.join(''))
      }
    }

    if (insertFontFamilies) {
      const insertedFamilies = fallbackMap.map(f => `"${f.name}"`).join(', ')
      for (const index of fallbackOptions.indices) {
        s.prependLeft(index, `, ${insertedFamilies}`)
      }
    }
  }

  await Promise.all(Array.from(groupedUsages.values(), usage => addFontFaceDeclaration(usage.fontFamily, usage)))
  options.exposeUsage?.(id, usages)

  return s
}
