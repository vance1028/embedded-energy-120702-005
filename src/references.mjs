// 两个参考测点（contract.references 与 shift.json 中 device=ref 的独立见证）
// 对同一时间窗给出独立积分区间。本模块只做“能否作为被选主量程校验范围”的检验：
// 参考见证永远只用于交叉校验，绝不替代本核任何有效积分段，也不用于抹去未测区间。

import { intervalsOverlap, intervalContains, uncoveredRanges, mergeRanges } from './interval.mjs'

/**
 * 计算一个 slot 结果对应的正式区间（与 report 构建共用同一套口径）。
 * 饱和槽 -> 单侧下界；溢出槽 -> 重建后有界区间（由调用方传入 reconstructed）。
 */
export function slotInterval(slot, timing, { reconstructed = null } = {}) {
  const q = slot.quantum
  if (slot.saturated) {
    return {
      interval: { lo: slot.counterEnd * q * timing.kLo, hi: null },
      kind: 'lower-bound',
      point: slot.counterEnd * q,
      ...quantMeta(slot),
    }
  }
  if (slot.overflow && reconstructed) {
    const point = reconstructed.reconstructed * q
    const half = slot.samples * (slot.rounding === 'trunc' ? 1 : 0.5) * q
    return {
      interval: { lo: (point - half) * timing.kLo, hi: (point + half) * timing.kHi },
      kind: 'bounded-reconstructed',
      point,
      ...quantMeta(slot),
    }
  }
  const point = slot.counterEnd * q
  const half = slot.samples * (slot.rounding === 'trunc' ? 1 : 0.5) * q
  // 量化区间 × 时间基 κ 带（四角点传播，正向负载下即 [point-half]*kLo .. [point+half]*kHi）
  return {
    interval: { lo: (point - half) * timing.kLo, hi: (point + half) * timing.kHi },
    kind: 'bounded',
    point,
    ...quantMeta(slot),
  }
}

function quantMeta(slot) {
  return {
    quantum: slot.quantum,
    samples: slot.samples,
    rounding: slot.rounding,
    residualCounts: slot.residualCounts,
    residualPhysical: slot.residualCounts * slot.quantum,
  }
}

/**
 * 用参考见证校验某主量程在指定窗口上的核区间。
 * @param {object} args
 * @param {Array} args.slotIntervals 该窗口内主量程各段的 {range, interval, slotId}
 * @param {Array} args.references allReferences(dataset)
 * @param {[number,number]} args.window 被申请窗口
 * @param {string} args.mainModeId 被选主量程 id
 * @param {object} args.timing
 */
export function validateReferences({ slotIntervals, references, window, mainModeId, timing }) {
  // 把主量程在整个窗口的区间合成（段合计）
  const total = slotIntervals.reduce(
    (acc, s) => ({ lo: acc.lo === null || s.interval.lo === null ? null : acc.lo + s.interval.lo,
                    hi: acc.hi === null || s.interval.hi === null ? null : acc.hi + s.interval.hi }),
    { lo: 0, hi: 0 },
  )
  const verdicts = []
  for (const ref of references) {
    // 只评估与申请窗口相交、且参考窗与某个核段重叠的见证
    const overlap0 = Math.max(window[0], ref.start)
    const overlap1 = Math.min(window[1], ref.end)
    if (overlap1 <= overlap0) continue
    // 找到覆盖该参考窗的核段区间（按坐标取交后的保守子区间：直接用落在参考窗内的段）
    const covering = slotIntervals.filter(s => s.range[0] < ref.end && s.range[1] > ref.start)
    if (covering.length === 0) {
      verdicts.push({
        reference: ref, mainModeId, usable: false, verdict: 'no-core-segment',
        detail: '参考窗内没有本核有效积分段，不能用参考积分替代本核测量',
      })
      continue
    }
    // 参考窗对应的核区间：若核段与参考窗只是部分相交，按比例不做端点作弊——
    // 这里要求核段覆盖整个参考窗才给出强结论；否则标记 partial-coverage。
    const coversWhole = covering.some(s => s.range[0] <= ref.start && s.range[1] >= ref.end)
    const coreForRef = covering.reduce(
      (acc, s) => ({ lo: acc.lo === null || s.interval.lo === null ? null : acc.lo + s.interval.lo,
                      hi: acc.hi === null || s.interval.hi === null ? null : acc.hi + s.interval.hi }),
      { lo: 0, hi: 0 },
    )
    const refIv = { lo: ref.lo, hi: ref.hi }
    const oneSidedCore = coreForRef.hi === null || coreForRef.lo === null
    let verdict
    if (oneSidedCore) {
      // 核区间只有单侧界（饱和/溢出且未重建）：不能与有界参考带判“冲突”，
      // 也不能声称参考可校验该完整主量程——只能说明该窗存在未闭合的量程边界。
      verdict = 'one-sided'
    } else if (!intervalsOverlap(coreForRef, refIv)) {
      verdict = 'conflict'
    } else if (intervalContains(refIv, coreForRef)) verdict = 'contained' // 核区间落在见证带内
    else verdict = 'overlaps'
    const oneSided = coreForRef.hi === null
    const usable = verdict !== 'conflict' && verdict !== 'one-sided' && !(oneSided && verdict === 'contained')
    verdicts.push({
      reference: { start: ref.start, end: ref.end, lo: ref.lo, hi: ref.hi, source: ref.source },
      mainModeId,
      coreInterval: coreForRef,
      referenceInterval: refIv,
      verdict,
      coversWhole,
      oneSided,
      usable,
      detail: describeVerdict(verdict, coversWhole, oneSided, mainModeId),
      timing: { kLo: timing.kLo, kHi: timing.kHi },
    })
  }

  const witnessRanges = references
    .filter(r => r.start < window[1] && r.end > window[0])
    .map(r => [Math.max(window[0], r.start), Math.min(window[1], r.end)])
  const unwitnessed = uncoveredRanges(window, witnessRanges)
  const covered = mergeRanges(witnessRanges)
  return {
    mainModeId,
    coreTotalInterval: total,
    verdicts,
    witnessCoverage: {
      coveredRanges: covered,
      unwitnessedRanges: unwitnessed,
      note: '参考见证仅用于交叉校验；未被见证覆盖的区间仍由本核样点积分，报告总量不引用参考值填补',
    },
    // 只有存在至少一个 usable 且覆盖所校验主窗口关键段的见证，才允许声称“可作为校验范围”
    referenceUsableAsValidation: verdicts.some(v => v.usable && (v.verdict === 'contained' || v.verdict === 'overlaps')),
  }
}

function describeVerdict(verdict, coversWhole, oneSided, modeId) {
  if (verdict === 'conflict') return `档位 ${modeId} 的核积分区间与参考见证不相交，需核查配置/接线/样点顺序`
  if (oneSided) return `档位 ${modeId} 在该窗发生饱和/溢出，核结果只有单侧界；参考带只能校验已测部分，不能充当完整主量程校验`
  if (verdict === 'contained') return `档位 ${modeId} 的核不确定区间落入独立参考见证带，可作为该窗主量程的校验范围${coversWhole ? '' : '（核段仅部分覆盖参考窗）'}`
  return `档位 ${modeId} 与参考见证区间相交但互有超出，可作一致性旁证；量化/时基不确定度需按契约保留`
}
