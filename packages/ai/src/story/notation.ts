import type { Seg } from '@monogatari/rpc/content'

/**
 * Furigana notation, as the prompts ask the model to write it: 駅[えき]で.
 * Ported from internal/game/model.go on main.
 */

const HAN = /\p{Script=Han}/u
const KANA = /^[\p{Script=Hiragana}\p{Script=Katakana}ー・\u3000-\u303f\uff00-\uffef]+$/u
const HIRAGANA = /\p{Script=Hiragana}/u

/** A kanji character, including the iteration mark 々. */
export const isHan = (ch: string): boolean => ch === '々' || HAN.test(ch)

/** True when the text contains a kanji. */
export const hasHan = (s: string): boolean => {
  for (const ch of s) if (isHan(ch)) return true
  return false
}

/** Kana only: hiragana, katakana, the long vowel mark ー and the middle dot ・. */
export const isKana = (s: string): boolean => s !== '' && KANA.test(s)

/** True when the text contains hiragana. */
export const hasHiragana = (s: string): boolean => HIRAGANA.test(s)

const isOpenBracket = (c: string | undefined): boolean => c === '[' || c === '［'
const isCloseBracket = (c: string | undefined): boolean => c === ']' || c === '］'

/**
 * Turns "駅[えき]で" into segments with furigana on the kanji. A reading after
 * kana (for example a katakana name) is dropped: only kanji get furigana.
 */
export const parseNotation = (s: string): Array<Seg> => {
  const rs = Array.from(s)
  const out: Array<Seg> = []
  let buf: Array<string> = []
  const flush = () => {
    if (buf.length > 0) {
      out.push({ text: buf.join('') })
      buf = []
    }
  }
  let i = 0
  while (i < rs.length) {
    const ch = rs[i] ?? ''
    if (isHan(ch)) {
      let j = i
      while (j < rs.length && isHan(rs[j] ?? '')) j++
      if (j < rs.length && isOpenBracket(rs[j])) {
        let k = j + 1
        while (k < rs.length && !isCloseBracket(rs[k])) k++
        if (k < rs.length) {
          flush()
          out.push({ text: rs.slice(i, j).join(''), reading: rs.slice(j + 1, k).join('') })
          i = k + 1
          continue
        }
      }
      buf.push(...rs.slice(i, j))
      i = j
      continue
    }
    if (isOpenBracket(ch) && buf.length > 0 && isKana(buf[buf.length - 1] ?? '')) {
      let k = i + 1
      while (k < rs.length && !isCloseBracket(rs[k])) k++
      if (k < rs.length) {
        i = k + 1
        continue
      }
    }
    buf.push(ch)
    i++
  }
  flush()
  return out
}

/** The text of a chunk, without furigana. */
export const chunkText = (c: ReadonlyArray<Seg>): string => c.map((s) => s.text).join('')
