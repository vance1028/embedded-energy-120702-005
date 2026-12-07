import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  iv, addIntervals, sumIntervals, scaleInterval, multiplyIntervals,
  intervalsOverlap, intervalContains, quantizationInterval, timingBand,
  combineUncertainty, auditTotal, windowSampleIndices, mergeRanges, uncoveredRanges,
} from '../src/interval.mjs'

const approx = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`)
const approxIv = (got, want) => {
  assert.equal(got.lo === null, want.lo === null)
  assert.equal(got.hi === null, want.hi === null)
  if (got.lo !== null) approx(got.lo, want.lo)
  if (got.hi !== null) approx(got.hi, want.hi)
}

test('区间加法严格按端点之和，null 无穷传播', () => {
  approxIv(addIntervals(iv(0.2, 0.3), iv(4.7, 5.1)), { lo: 4.9, hi: 5.4 })
  const lower = iv(8, null)
  const normal = iv(0.2, 0.3)
  approxIv(addIntervals(lower, normal), { lo: 8.2, hi: null })
  approxIv(sumIntervals([iv(1, 2), iv(3, 4)]), { lo: 4, hi: 6 })
  assert.throws(() => iv(2, 1), /非法区间/)
})

test('区间乘法枚举四角点，避免有利端点组合', () => {
  // 量化区间 × κ 带：正向区间
  const q = iv(4.84, 4.91)
  const k = iv(0.95, 1.05)
  const prod = multiplyIntervals(q, k)
  assert.ok(Math.abs(prod.lo - 4.84 * 0.95) < 1e-9)
  assert.ok(Math.abs(prod.hi - 4.91 * 1.05) < 1e-9)
  // 含负端点时四角点取 min/max
  const mixed = multiplyIntervals(iv(-1, 2), iv(0.5, 2))
  assert.equal(mixed.lo, -2)
  assert.equal(mixed.hi, 4)
  assert.deepEqual(scaleInterval(iv(1, 3), 2), { lo: 2, hi: 6 })
})

test('量化不确定区间：最近舍入每样点 0.5 LSB，截断 1 LSB', () => {
  const near = quantizationInterval({ counter: 39, frac: 3, samples: 18, rounding: 'ties-even' })
  assert.equal(near.quantum, 0.125)
  assert.ok(Math.abs(near.halfWidth - 18 * 0.5 * 0.125) < 1e-12) // 1.125
  assert.deepEqual(near.interval, { lo: 3.75, hi: 6 })
  const trunc = quantizationInterval({ counter: 10, frac: 2, samples: 4, rounding: 'trunc' })
  assert.equal(trunc.halfWidth, 4 * 1 * 0.25)
})

test('时间基带 κ 与时长带按 intervalUs 配置计算', () => {
  const t = timingBand([95, 105], 26)
  assert.equal(t.nominalUs, 100)
  assert.equal(t.kLo, 0.95)
  assert.equal(t.kHi, 1.05)
  assert.deepEqual(t.durationUs, [2470, 2730])
  const combined = combineUncertainty(quantizationInterval({ counter: 64, frac: 8, samples: 4, rounding: 'ties-even' }), t)
  // point=0.25 half=4*0.5/256=0.0078125 -> [0.2421875,0.2578125] ×[0.95,1.05]
  assert.ok(Math.abs(combined.lo - 0.2421875 * 0.95) < 1e-12)
  assert.ok(Math.abs(combined.hi - 0.2578125 * 1.05) < 1e-12)
  assert.throws(() => timingBand([0, 10], 1), /intervalUs/)
})

test('相交/包含判定', () => {
  assert.equal(intervalsOverlap(iv(4.6, 5.2), iv(4.7, 5.1)), true)
  assert.equal(intervalsOverlap(iv(5.21, 6), iv(4.7, 5.1)), false)
  assert.equal(intervalContains(iv(0.21, 0.28), iv(0.23, 0.27)), true)
  assert.equal(intervalContains(iv(0.21, 0.28), iv(0.2, 0.27)), false)
})

test('auditTotal 能识别凑有利组合的篡改合计', () => {
  const segments = [
    { segmentId: 'a', interval: iv(0.23, 0.27) },
    { segmentId: 'b', interval: iv(4.6, 5.16) },
  ]
  const good = { lo: 0.23 + 4.6, hi: 0.27 + 5.16 }
  assert.equal(auditTotal(segments, good).ok, true)
  // 作弊：下界取 a 的 lo + b 的 lo（正确），上界却只取... 构造一个与段和不符的合计
  const cheated = { lo: 0.23 + 4.6, hi: 5.1 } // 上界漏掉 a 的 0.27
  const audit = auditTotal(segments, cheated)
  assert.equal(audit.ok, false)
  assert.ok(audit.differences.some(d => d.includes('total.hi')))
  // 倒置段被抓
  const badSeg = [{ segmentId: 'x', interval: { lo: 2, hi: 1 } }]
  assert.equal(auditTotal(badSeg, { lo: 2, hi: 1 }).ok, false)
})

test('窗口坐标按半开展开；见证覆盖与未覆盖间隙正确', () => {
  assert.deepEqual(windowSampleIndices([17, 21]), [17, 18, 19, 20])
  assert.deepEqual(mergeRanges([[13, 17], [17, 21], [21, 39]]), [[13, 39]])
  const gaps = uncoveredRanges([10, 55], [{ start: 10, end: 25 }, { start: 39, end: 55 }])
  assert.deepEqual(gaps, [[25, 39]]) // 大峰段无参考见证
  assert.deepEqual(uncoveredRanges([13, 39], [{ start: 13, end: 17 }, { start: 17, end: 21 }, { start: 21, end: 39 }]), [])
})
