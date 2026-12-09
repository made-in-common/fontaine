import type { CssNode, Declaration, FunctionNode, Raw, Value } from 'css-tree'
import type { FontFaceData } from 'unifont'
import { parse } from 'css-tree'

const weightMap: Record<string, string> = {
  100: 'Thin',
  200: 'ExtraLight',
  300: 'Light',
  400: 'Regular',
  500: 'Medium',
  600: 'SemiBold',
  700: 'Bold',
  800: 'ExtraBold',
  900: 'Black',
}

const styleMap: Record<string, string> = {
  italic: 'Italic',
  oblique: 'Oblique',
  normal: '',
}

// https://developer.mozilla.org/en-US/docs/Web/CSS/font-family
/* A generic family name only */
const _genericCSSFamilies = [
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
] as const
export type GenericCSSFamily = typeof _genericCSSFamilies[number]
const genericCSSFamilies = new Set(_genericCSSFamilies)

/* Families that ship with an operating system. Names a provider serves, such as `Roboto`, must stay out. */
const systemFontFamilies = new Set([
  '-apple-system',
  'apple color emoji',
  'blinkmacsystemfont',
  'cambria',
  'consolas',
  'courier',
  'courier new',
  'georgia',
  'helvetica',
  'helvetica neue',
  'liberation mono',
  'liberation sans',
  'liberation serif',
  'lucida console',
  'lucida grande',
  'menlo',
  'monaco',
  'noto color emoji',
  'segoe ui',
  'segoe ui emoji',
  'segoe ui symbol',
  'sf mono',
  'sfmono-regular',
  'tahoma',
  'times',
  'times new roman',
  'verdana',
])

export function isSystemFontFamily(fontFamily: string): boolean {
  return systemFontFamilies.has(fontFamily.toLowerCase())
}

/** Whether a font family name refers to an emoji family. */
export function isEmojiFontFamily(fontFamily: string): boolean {
  return /emoji/i.test(fontFamily)
}

/* Global values */
const globalCSSValues = new Set([
  'inherit',
  'initial',
  'revert',
  'revert-layer',
  'unset',
])

function isFamilyName(name: string) {
  return !genericCSSFamilies.has(name as GenericCSSFamily) && !globalCSSValues.has(name)
}

/* Keywords that may precede the size in the `font` shorthand */
const fontShorthandKeywords = new Set([
  'normal',
  'italic',
  'oblique',
  'bold',
  'bolder',
  'lighter',
  'small-caps',
  'ultra-condensed',
  'extra-condensed',
  'condensed',
  'semi-condensed',
  'semi-expanded',
  'expanded',
  'extra-expanded',
  'ultra-expanded',
])

const angleUnits = new Set(['deg', 'grad', 'rad', 'turn'])

function isAngleDimension(node: CssNode): boolean {
  return node.type === 'Dimension' && angleUnits.has(node.unit.toLowerCase())
}

function isAngleValue(node: CssNode): boolean {
  if (node.type === 'Function') {
    return node.children.toArray().some(isAngleDimension)
  }
  return isAngleDimension(node)
}

function isFontWeightNumber(value: string): boolean {
  const weight = Number(value)
  return weight >= 1 && weight <= 1000
}

/** Whether a function computes a length or percentage, and so supplies the `font` shorthand size rather than a prefix component. */
function isNumericFunction(node: FunctionNode): boolean {
  return node.children.toArray().some(child => child.type === 'Dimension' || child.type === 'Percentage')
}

/**
 * Whether a node is a `font` shorthand component other than the size.
 *
 * A `var()` only supplies the size when the family list follows it, since every other component precedes the size.
 */
function isShorthandPrefix(node: CssNode | undefined): boolean {
  if (node?.type === 'Function') {
    return true
  }
  if (node?.type === 'Number') {
    return isFontWeightNumber(node.value)
  }
  return node?.type === 'Identifier' && fontShorthandKeywords.has(node.name.toLowerCase())
}

function fontShorthandFamilyIndex(children: CssNode[]): number {
  let index = 0
  let afterOblique = false
  for (; index < children.length; index++) {
    const child = children[index]!
    if (child.type === 'Number' && isFontWeightNumber(child.value)) {
      afterOblique = false
      continue
    }
    if (afterOblique && isAngleValue(child)) {
      afterOblique = false
      continue
    }
    if (child.type === 'Function') {
      if (isNumericFunction(child) || !isShorthandPrefix(children[index + 1])) {
        break
      }
      afterOblique = false
      continue
    }
    if (child.type !== 'Identifier' || !fontShorthandKeywords.has(child.name.toLowerCase())) {
      break
    }
    afterOblique = child.name.toLowerCase() === 'oblique'
  }

  index++
  const separator = children[index]
  if (separator?.type === 'Operator' && separator.value === '/') {
    index += 2
  }

  return index
}

function familyChildren(node: Declaration): CssNode[] {
  const value = parseValue(node)
  if (!value) {
    return []
  }
  const children = value.children.toArray()
  return node.property.toLowerCase() === 'font'
    ? children.slice(fontShorthandFamilyIndex(children))
    : children
}

const parsedValues = new WeakMap<Raw, Value | null>()

function parseValue(node: Declaration): Value | undefined {
  if (node.value.type !== 'Raw')
    return node.value
  let value = parsedValues.get(node.value)
  if (value === undefined) {
    try {
      value = parse(node.value.value, { context: 'value', positions: true, offset: node.value.loc?.start.offset }) as Value
    }
    catch {
      value = null
    }
    parsedValues.set(node.value, value)
  }
  return value ?? undefined
}

export function extractGeneric(node: Declaration): GenericCSSFamily | undefined {
  const value = parseValue(node)
  if (!value) {
    return
  }
  for (const child of value.children) {
    if (child.type === 'Identifier' && genericCSSFamilies.has(child.name as GenericCSSFamily)) {
      return child.name as GenericCSSFamily
    }
  }
}

export function extractEndOfFirstFamily(node: Declaration): number | undefined {
  const children = familyChildren(node)
  let hasFamily = false
  for (const child of children) {
    if (child.type === 'String') {
      return child.loc!.end.offset!
    }
    if (child.type === 'Identifier' && isFamilyName(child.name)) {
      hasFamily = true
    }
    if (hasFamily && child.type === 'Operator' && child.value === ',') {
      return child.loc!.start.offset!
    }
  }
  return children.at(-1)?.loc?.end.offset
}

/**
 * Family names declared in a `font-family` value, in order.
 *
 * `untilGeneric` stops at the first generic family declared after a named family.
 */
export function extractFontFamilies(node: Declaration, options: { untilGeneric?: boolean } = {}): string[] {
  const families = [] as string[]
  // Use buffer strategy to handle unquoted 'minified' font-family names
  let buffer = ''
  let seenFamily = false
  for (const child of familyChildren(node)) {
    if (child.type === 'Identifier' && genericCSSFamilies.has(child.name as GenericCSSFamily)) {
      if (options.untilGeneric && seenFamily) {
        break
      }
      continue
    }
    if (child.type === 'Identifier' && isFamilyName(child.name)) {
      seenFamily = true
      buffer = buffer
        ? `${buffer} ${child.name}`
        : child.name
    }
    if (buffer && child.type === 'Operator' && child.value === ',') {
      families.push(buffer.replace(/\\/g, ''))
      buffer = ''
    }
    if (buffer && child.type === 'Dimension') {
      buffer = (`${buffer} ${child.value}${child.unit}`).trim()
    }
    if (child.type === 'String') {
      seenFamily = true
      families.push(child.value)
    }
  }

  if (buffer) {
    families.push(buffer.replace(/\\/g, ''))
  }

  return families
}

export function addLocalFallbacks(fontFamily: string, data: FontFaceData[]): FontFaceData[] {
  for (const face of data) {
    const style = (face.style ? styleMap[face.style] : '') ?? ''

    if (Array.isArray(face.weight)) {
      face.src.unshift(({
        name: ([fontFamily, 'Variable', style].join(' ')).trim(),
      }))
    }
    else if (face.src[0] && !('name' in face.src[0])) {
      const weights = [face.weight]
        .map(weight => weightMap[weight!])
        .filter(Boolean)

      for (const weight of weights) {
        if (weight === 'Regular') {
          face.src.unshift({
            name: ([fontFamily, style].join(' ')).trim(),
          })
        }
        face.src.unshift({
          name: ([fontFamily, weight, style].join(' ')).trim(),
        })
      }
    }
  }
  return data
}
