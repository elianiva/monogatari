import { Schema } from 'effect'
import type { GrammarPoint, GrammarTab } from '@monogatari/rpc/table'
import { JLPT, isGrammarTab, parseNotation } from './model.ts'
import n1 from './grammar/n1.json'
import n2 from './grammar/n2.json'
import n3 from './grammar/n3.json'
import n4 from './grammar/n4.json'
import n5 from './grammar/n5.json'

/**
 * The grammar lists, copied from the Go server's `internal/game/grammar`. The
 * list is fixed data, never written by a model, each level ordered from most to
 * least useful. A point's id is its level and a SHA-1 prefix of its pattern, not
 * its position, so reordering a list never points a cached question at another
 * grammar point.
 */

const Entry = Schema.Struct({
  pattern: Schema.String,
  meaning: Schema.String,
  form: Schema.String,
})
const Entries = Schema.Array(Entry)

const RAW: Record<GrammarTab, unknown> = { N5: n5, N4: n4, N3: n3, N2: n2, N1: n1 }

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s)

/** SHA-1 of `s`, as a lowercase hex string. Web Crypto is async, so the digest is computed here. */
const sha1Hex = (s: string): string => {
  const data = bytes(s)
  const bitLen = data.length * 8
  const withPad = new Uint8Array((((data.length + 8) >> 6) + 1) << 6)
  withPad.set(data)
  withPad[data.length] = 0x80
  const view = new DataView(withPad.buffer)
  view.setUint32(withPad.length - 8, Math.floor(bitLen / 0x100000000))
  view.setUint32(withPad.length - 4, bitLen >>> 0)
  let h0 = 0x67452301
  let h1 = 0xefcdab89
  let h2 = 0x98badcfe
  let h3 = 0x10325476
  let h4 = 0xc3d2e1f0
  const w = new Uint32Array(80)
  for (let off = 0; off < withPad.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4)
    for (let i = 16; i < 80; i++) {
      const x = (w[i - 3] ?? 0) ^ (w[i - 8] ?? 0) ^ (w[i - 14] ?? 0) ^ (w[i - 16] ?? 0)
      w[i] = ((x << 1) | (x >>> 31)) >>> 0
    }
    let [a, b, c, d, e] = [h0, h1, h2, h3, h4]
    for (let i = 0; i < 80; i++) {
      const [f, k] =
        i < 20
          ? [(b & c) | (~b & d), 0x5a827999]
          : i < 40
            ? [b ^ c ^ d, 0x6ed9eba1]
            : i < 60
              ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
              : [b ^ c ^ d, 0xca62c1d6]
      const temp = ((((a << 5) | (a >>> 27)) >>> 0) + (f >>> 0) + e + k + (w[i] ?? 0)) >>> 0
      e = d
      d = c
      c = ((b << 30) | (b >>> 2)) >>> 0
      b = a
      a = temp
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
  }
  return [h0, h1, h2, h3, h4].map((h) => h.toString(16).padStart(8, '0')).join('')
}

export const grammarId = (level: GrammarTab, pattern: string): string =>
  `${level.toLowerCase()}-${sha1Hex(pattern).slice(0, 8)}`

const decodeLevel = (level: GrammarTab): Array<GrammarPoint> => {
  const decoded = Schema.decodeUnknownSync(Entries)(RAW[level])
  return decoded.map((g) => ({ id: grammarId(level, g.pattern), level, ...g }))
}

/** Every grammar point from N5 to N1, in list order. */
export const grammarPoints: ReadonlyArray<GrammarPoint> = JLPT.flatMap(decodeLevel)

const byId = new Map(grammarPoints.map((g) => [g.id, g] as const))

export const grammarById = (id: string): GrammarPoint | undefined => byId.get(id)

export const grammarLevel = (level: GrammarTab): Array<GrammarPoint> =>
  grammarPoints.filter((g) => g.level === level)

/** Named so the JSON tables and the Go loader agree on the level order. */
export const isKnownLevel = (level: string): level is GrammarTab => isGrammarTab(level)

/** Checks that every kanji has furigana and every reading is kana only. */
export const checkNotation = (s: string): string => {
  for (const seg of parseNotation(s)) {
    if (
      Array.from(seg.text).some((ch) => /[\p{Script=Han}々]/u.test(ch)) &&
      (seg.reading ?? '') === ''
    ) {
      return `${seg.text} has kanji but no furigana. Write it like 学校[がっこう]`
    }
    const reading = seg.reading ?? ''
    if (reading !== '' && !/^[\p{Script=Hiragana}\p{Script=Katakana}ー・]+$/u.test(reading)) {
      return `furigana ${reading} must be hiragana or katakana only`
    }
  }
  return ''
}

export const blank = '＿＿'

/** Removes spaces between two Japanese characters, which models add at lower levels. Spaces next to ASCII stay. */
export const joinJa = (s: string): string => {
  let out = s.replace(/\u3000/g, ' ')
  const gap = /([^\u0000-\u007f])[ \t]+([^\u0000-\u007f])/gu // oxlint-disable-line no-control-regex -- a control range names a non-ASCII character
  let prev = ''
  while (prev !== out) {
    prev = out
    out = out.replace(gap, '$1$2')
  }
  return out
}

/** Every third turn is open-ended. */
export const exerciseKind = (turn: number): 'choice' | 'write' =>
  turn % 3 === 2 ? 'write' : 'choice'

export const fillBlank = (sentence: string, option: string): string =>
  sentence.replace(blank, option)

/** The id of a question: a digest of its kind and text, so the same question in a pool shares an id. */
export const exerciseId = (e: {
  kind: 'choice' | 'write'
  sentence?: string
  stem?: string
}): string => sha1Hex(`${e.kind}|${e.sentence ?? ''}|${e.stem ?? ''}`).slice(0, 10)
