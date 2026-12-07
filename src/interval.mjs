// 区间算术与不确定性传播。
// 纪律：总区间只能由各有效积分段区间按“下界之和、上界之和”确定性相加得到；
// 任何报告都不允许把不同段的有利端点各取一次拼出不可能的净量。
//
// 区间表示：{ lo: number|null, hi: number|null, bound?: 'bounded'|'lower'|'upper' }
//   lo=null 表示 -∞，hi=null 表示 +∞。

export class IntervalError extends Error {}

export function iv(lo, hi, meta = {}) {
  if (lo !== null && hi !== null && lo > hi + 1e-12) {
    throw new IntervalError(`非法区间: lo=${lo} > hi=${hi}`)
  }
  return { lo, hi, ...meta }
}

export const UNBOUNDED = Object.freeze({ lo: null, hi: null })

/** 区间加法：端点独立相加，null 按无穷规则传播。 */
export function addIntervals(a, b) {
  const lo = a.lo === null || b.lo === null ? null : a.lo + b.lo
  const hi = a.hi === null || b.hi === null ? null : a.hi + b.hi
  return { lo, hi }
}

/** 多个区间相加（段合计的唯一合法构造路径）。 */
export function sumIntervals(intervals) {
  return intervals.reduce((acc, cur) => addIntervals(acc, cur), { lo: 0, hi: 0 })
}

/** 正系数缩放（时间基 κ 带恒为正）。 */
export function scaleInterval(a, k) {
  if (k < 0) throw new IntervalError('区间缩放系数必须非负')
  if (k === 0) return { lo: 0, hi: 0 }
  return {
    lo: a.lo === null ? null : a.lo * k,
    hi: a.hi === null ? null : a.hi * k,
  }
}

/** 两个区间相乘（用于量化区间 × 时间基 κ 带）；枚举四个角点，天然防止端点有利组合。 */
export function multiplyIntervals(a, b) {
  const endpoints = []
  for (const x of [a.lo, a.hi]) {
    for (const y of [b.lo, b.hi]) {
      if (x === null || y === null) continue // 本项目相乘的因子均为有界正带
      endpoints.push(x * y)
    }
  }
  if (endpoints.length === 0) return { lo: null, hi: null }
  return { lo: Math.min(...endpoints), hi: Math.max(...endpoints) }
}

/** 两区间是否有交集（允许容差）。 */
export function intervalsOverlap(a, b, eps = 1e-9) {
  const lo = Math.max(a.lo ?? -Infinity, b.lo ?? -Infinity)
  const hi = Math.min(a.hi ?? Infinity, b.hi ?? Infinity)
  return lo <= hi + eps
}

/** a 是否被 b 包含（用于参考见证强度判定）。 */
export function intervalContains(outer, inner, eps = 1e-9) {
  return (outer.lo === null || inner.lo === null ? false : inner.lo >= outer.lo - eps) &&
    (outer.hi === null || inner.hi === null ? false : inner.hi <= outer.hi + eps)
}

export function intervalWidth(a) {
  if (a.lo === null || a.hi === null) return Infinity
  return a.hi - a.lo
}

/**
 * 由定点计数结果构造量化不确定区间。
 * @param {number} counter 芯片累加器读回计数（模式 Q(frac) 整数）
 * @param {number} frac 模式小数位
 * @param {number} samples 本段样点数
 * @param {string} rounding 舍入契约
 * @param {object} [extra] { residualCounts: 实际精确残差(计数) }
 *
 * 最近舍入时每样点转换误差 ≤ 0.5 LSB（计数域），截断 ≤ 1 LSB；
 * 保守半宽 = samples * perSampleHalf / 2^frac（物理单位 U）。
 */
export function quantizationInterval({ counter, frac, samples, rounding, residualCounts = 0 }) {
  const quantum = 2 ** -frac
  const perSampleCountBound = rounding === 'trunc' ? 1 : 0.5
  const halfWidth = samples * perSampleCountBound * quantum
  const point = counter * quantum
  return {
    point,
    quantum,
    samples,
    rounding,
    halfWidth,
    residualPhysical: residualCounts * quantum,
    interval: iv(point - halfWidth, point + halfWidth),
  }
}

/** 饱和读回给出的单侧证据下界：计数器钉在 max，锁存证实钳位发生。 */
export function lowerBoundFromSaturation({ maxCount, frac, latch, direction = 'high' }) {
  const quantum = 2 ** -frac
  if (direction !== 'high') {
    // 负向饱和给出上界（本实验波形为正向负载，保留通用实现）
    return { point: maxCount * quantum, interval: iv(null, maxCount * quantum), latch }
  }
  return {
    point: maxCount * quantum,
    quantum,
    interval: iv(maxCount * quantum, null),
    latch,
  }
}

/** 时间基带：intervalUs=[lo,hi] µs，以中点为标称 κ=1，返回 κ 区间与段时长带。 */
export function timingBand(intervalUs, sampleSlots) {
  const [tLo, tHi] = intervalUs
  if (!Array.isArray(intervalUs) || !(tLo > 0 && tHi >= tLo)) {
    throw new IntervalError(`intervalUs 必须是正的 [min,max]，收到 ${JSON.stringify(intervalUs)}`)
  }
  const nominal = (tLo + tHi) / 2
  return {
    tLo, tHi, nominalUs: nominal,
    kLo: tLo / nominal,
    kHi: tHi / nominal,
    durationUs: [sampleSlots * tLo, sampleSlots * tHi],
    relativeTolerance: (tHi - tLo) / (tHi + tLo), // (hi-lo)/(2*mid)
  }
}

/** 把量化区间与时间基 κ 带合并为段的正式区间。 */
export function combineUncertainty(qInterval, timing) {
  const kBand = iv(timing.kLo, timing.kHi)
  return multiplyIntervals(qInterval.interval, kBand)
}

/**
 * 报告端审计：重算合计并与报告自带 total 比对。
 * 返回 {ok, differences[]}。这是“不能凑有利组合”的接收端闸门。
 */
export function auditTotal(segments, reportedTotal, eps = 1e-7) {
  const expected = sumIntervals(segments.map(s => s.interval))
  const diffs = []
  const cmp = (name, got, want) => {
    if (got === null || want === null) {
      if (got !== want) diffs.push(`${name}: 端点空值不一致 got=${got} want=${want}`)
    } else if (Math.abs(got - want) > eps * Math.max(1, Math.abs(want))) {
      diffs.push(`${name}: got=${got} want=${want}`)
    }
  }
  cmp('total.lo', reportedTotal?.lo ?? null, expected.lo)
  cmp('total.hi', reportedTotal?.hi ?? null, expected.hi)
  // 每段自身必须满足 lo<=hi（iv 构造时已校验，这里再防篡改）
  for (const s of segments) {
    if (s.interval && s.interval.lo !== null && s.interval.hi !== null && s.interval.lo > s.interval.hi + eps) {
      diffs.push(`段 ${s.segmentId} 区间上下界倒置`)
    }
  }
  return { ok: diffs.length === 0, expected, differences: diffs }
}

/** 把坐标窗口 [a,b) 展开为样点序号数组（约定：JSON 中的 [start,end] 按半开区间处理）。 */
export function windowSampleIndices(window) {
  if (!Array.isArray(window) || window.length !== 2) throw new IntervalError(`窗口必须是 [start,end]，收到 ${JSON.stringify(window)}`)
  const [start, end] = window
  if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) {
    throw new IntervalError(`窗口坐标必须是整数且 end>=start: ${JSON.stringify(window)}`)
  }
  const indices = []
  for (let i = start; i < end; i++) indices.push(i)
  return indices
}

/** 合并相邻坐标区间（用于见证覆盖分析），输入为半开区间数组。 */
export function mergeRanges(ranges) {
  const sorted = ranges
    .map(([a, b]) => [a, b])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0] || x[1] - y[1])
  const merged = []
  for (const r of sorted) {
    const last = merged[merged.length - 1]
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1])
    else merged.push([...r])
  }
  return merged
}

/** 求 W 中未被 witnesses 覆盖的半开子区间。 */
export function uncoveredRanges(window, witnesses) {
  const [w0, w1] = window
  const covered = mergeRanges(witnesses.map(w => [w.start ?? w[0], w.end ?? w[1]]))
  const gaps = []
  let cursor = w0
  for (const [a, b] of covered) {
    if (b <= cursor) continue
    if (a > cursor) gaps.push([cursor, Math.min(a, w1)])
    cursor = Math.max(cursor, b)
    if (cursor >= w1) break
  }
  if (cursor < w1) gaps.push([cursor, w1])
  return gaps.filter(([a, b]) => b > a)
}
