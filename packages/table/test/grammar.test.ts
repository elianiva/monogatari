import { describe, expect, test } from 'vitest'
import { grammarById, grammarId, grammarLevel, grammarPoints } from '../src/grammar.ts'

describe('grammar lists', () => {
  test('hold every point from N5 to N1, with stable ids', () => {
    expect(grammarPoints.length).toBeGreaterThanOrEqual(800)
    expect(grammarLevel('N5').length).toBe(121)
    expect(grammarLevel('N1').length).toBe(175)
    expect(grammarPoints[0]?.id).toBe(grammarId('N5', '〜は〜です'))
    expect(grammarPoints[0]?.pattern).toBe('〜は〜です')
    expect(grammarById('n4-52373cae')?.level).toBe('N4')
    expect(grammarById('n5-0278a89d')?.pattern).toBe('〜は〜です')
    expect(new Set(grammarPoints.map((g) => g.id)).size).toBe(grammarPoints.length)
  })
})
