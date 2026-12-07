// 定点计量核（纯逻辑，不依赖网络）：
//  - 按“当时配置”的输入符号/Q 格式与舍入契约，把每路合成样点转成当前档位 Q(frac) 整数增量；
//  - 在位宽累加器中按来件顺序累进（老核饱和 / 新核溢出标志）；
//  - 以“档位激活 + 连续样点段”为一个 Slot 记账，段间只用物理区间相加，绝不跨配置减原始计数；
//  - 提供在真实读回边界重建连续数的账本信息与在途样点前沿。

import {
  convertQ, createAccumulator, SaturatingAccumulator, OverflowAccumulator,
} from './fixedpoint.mjs'
import { windowSampleIndices } from './interval.mjs'

let slotSeq = 0
export function newSlotId(prefix = 'slot') {
  slotSeq += 1
  return `${prefix}_${Date.now().toString(36)}_${slotSeq.toString(36)}_${slotSeq}`
}

/**
 * 在途样点前沿：样点必须先 submit，处理并经真实读回确认后 ack；
 * 档位切换/重建边界只能落在 ackedThrough 之后，防止把仍在途的样点当作已处理。
 */
export class ProcessingFrontier {
  /** @param {number} baseSeq 本槽起始样点坐标，连续确认前缀从 baseSeq-1 起算 */
  constructor(baseSeq = 0) {
    this.baseSeq = baseSeq
    this.pending = new Set()
    this.acked = new Set()
    this.ackedThrough = baseSeq - 1
    this.submittedCount = 0
  }

  submit(seq) {
    if (this.acked.has(seq)) throw new Error(`样点 ${seq} 已确认，不能重复提交`)
    this.pending.add(seq)
    this.submittedCount += 1
  }

  ack(seq) {
    this.pending.delete(seq)
    this.acked.add(seq)
    if (seq === this.ackedThrough + 1) {
      this.ackedThrough = seq
      while (this.acked.has(this.ackedThrough + 1)) {
        this.acked.add(this.ackedThrough + 1)
        this.pending.delete(this.ackedThrough + 1)
        this.ackedThrough += 1
      }
    }
    return this.ackedThrough
  }

  get pendingCount() { return this.pending.size }
  get drained() { return this.pending.size === 0 }

  /** 切换边界：返回允许生效的下一样点序号；有在途样点时拒绝切换。 */
  switchBoundary() {
    if (!this.drained) {
      throw new Error(`仍有 ${this.pending.size} 个在途样点未读回确认（${[...this.pending].slice(0, 5).join(',')}…），不能切换档位`)
    }
    return this.ackedThrough + 1
  }
}

/**
 * 执行一个积分段（Slot）。
 * @param {object} args
 * @param {object} args.contract 已签契约
 * @param {object} args.mode 档位定义 {fractionBits,max,...}
 * @param {string} args.modeId
 * @param {string} args.channelId
 * @param {number[]} args.codes 该通道完整码数组（按样点坐标对齐）
 * @param {[number,number]} args.range 半开坐标区间 [start,end)
 * @param {string} args.activationId 板端真实使能证据 id
 * @param {SaturatingAccumulator|OverflowAccumulator} [args.accumulator] 可注入（板端镜像驱动复用）
 * @param {Function} [args.onStep] 每样点回调 (step)=>void，可异步（逐点寄存器镜像）
 * @param {ProcessingFrontier} [args.frontier]
 * @returns {Promise<object>} SlotResult
 */
export async function runSlot({
  contract, mode, modeId, channelId, codes, range, activationId, configId = null,
  accumulator = null, onStep = null, frontier = null, slotId = null,
}) {
  const input = contract.input
  const rounding = contract.rounding
  const fi = input.fractionBits
  const fm = mode.fractionBits
  const indices = windowSampleIndices(range)
  const acc = accumulator ?? createAccumulator(contract.accumulator, mode)
  const sid = slotId ?? newSlotId()

  // 转换前精确和 Z = Σ c_i * 2^(fm-fi)，用 {分子, 分母} 整数维护：
  // fm>=fi 时 Z 本身是整数；fm<fi 时分母为 2^(fi-fm)。
  const zDen = fm >= fi ? 1 : 2 ** (fi - fm)
  let zNum = 0
  let roundedSum = 0 // Σ n_i（每样点按契约舍入后的整数增量）
  const steps = []
  let firstClampSeq = null
  let clamp = false
  let overflow = false
  let firstOverflowSeq = null

  for (const seq of indices) {
    if (seq < 0 || seq >= codes.length) {
      throw new Error(`样点序号 ${seq} 超出通道 ${channelId} 长度 ${codes.length}（窗口 ${JSON.stringify(range)}）`)
    }
    const code = codes[seq]
    const n = convertQ(code, fi, fm, rounding)
    zNum += fm >= fi ? code * 2 ** (fm - fi) : code
    const result = acc.add(n, seq)
    if (result.clamped) {
      clamp = true
      if (firstClampSeq === null) firstClampSeq = seq
    }
    if (result.overflow) {
      overflow = true
      if (firstOverflowSeq === null) firstOverflowSeq = seq
    }
    roundedSum += n
    const step = {
      seq, code, increment: n, accValue: result.value,
      clamped: !!result.clamped, overflow: !!result.overflow,
    }
    if (steps.length < 96) steps.push(step)
    if (frontier) frontier.submit(seq)
    if (onStep) await onStep(step, acc)
  }

  const residualCounts = zNum / zDen - roundedSum // 精确舍入残差（Qfm 计数域，可能为小数）
  const boundary = acc.readBoundary()
  const saturated = acc instanceof SaturatingAccumulator ? acc.saturated : false
  const overflowFlag = acc instanceof OverflowAccumulator ? acc.overflow : false

  return {
    slotId: sid,
    configId,
    activationId,
    channelId,
    modeId,
    fractionBits: fm,
    quantum: 2 ** -fm,
    range: [range[0], range[1]],
    seqRange: [indices[0], indices[indices.length - 1] + 1], // 半开
    samples: indices.length,
    counterEnd: boundary.counter,
    registerBits: boundary.counterBits ?? null,
    saturated,
    overflow: overflowFlag,
    clampCount: acc.clampCount ?? 0,
    firstClampSeq,
    firstOverflowSeq,
    preClampValue: acc.preClampValue ?? null,
    overflowCount: acc.overflowCount ?? 0,
    continuousCounter: acc instanceof OverflowAccumulator ? acc.continuous : null,
    roundedSum,
    zNumerator: zNum,
    zDenominator: zDen,
    residualCounts,
    rounding,
    steps,
  }
}

/**
 * 新核溢出槽的连续数重建：用独立溢出次数 + 位宽回绕寄存器值还原。
 * 返回 Q(fm) 计数域下的连续整数（模型账本与板端读回对账后使用）。
 */
export function reconstructOverflow(slot, bits) {
  if (!slot.overflow) return { reconstructed: slot.counterEnd, exact: true, method: 'no-overflow' }
  const modulus = 2 ** bits
  const wrappedUnsigned = ((slot.registerBits ?? slot.counterEnd) % modulus + modulus) % modulus
  const reconstructed = slot.overflowCount * modulus + wrappedUnsigned
  return {
    reconstructed,
    exact: true,
    method: 'wrap-plus-overflow-count',
    overflowCount: slot.overflowCount,
    wrapped: wrappedUnsigned,
    note: '溢出标志独立于计数寄存器；在真实读回边界读取 overflow/overflowCount/counter 后重建连续数',
  }
}

/**
 * 老核饱和槽的重建锚点：饱和只给出单侧证据。
 * 在真实读回边界记录 (序号前沿, 钉死计数, 锁存, boot/tick)，后续槽以区间相加接续。
 */
export function saturationAnchor(slot, boardBoundary = {}) {
  return {
    kind: 'saturation-lower-anchor',
    slotId: slot.slotId,
    activationId: slot.activationId,
    seqAtBoundary: slot.firstClampSeq ?? slot.seqRange[1] - 1,
    ackedThroughSeq: slot.seqRange[1] - 1,
    counter: slot.counterEnd,
    lowerPhysical: slot.counterEnd * slot.quantum,
    latch: 'saturated=1（板端读后清零）',
    board: boardBoundary,
    rule: '饱和槽不可继续累加；在该真实读回边界封账，后续样点进入新 arm 的接续槽，连续总量用物理区间相加，不得把饱和前后原始计数直接相减',
  }
}

/** 按波形相位把请求窗口切成代表性负载段（与相位取交，空隙补段），保证无缝覆盖。 */
export function segmentPlanByPhases(window, phases = []) {
  const [w0, w1] = window
  const hits = phases
    .map(p => ({ id: p.id, range: [Math.max(w0, p.range[0]), Math.min(w1, p.range[1])], load: p.load ?? null }))
    .filter(p => p.range[1] > p.range[0])
    .sort((a, b) => a.range[0] - b.range[0])
  if (hits.length === 0) return [{ id: 'window', range: [w0, w1], load: null }]
  const plan = []
  let cursor = w0
  for (const p of hits) {
    if (p.range[0] > cursor) plan.push({ id: `gap-${cursor}-${p.range[0]}`, range: [cursor, p.range[0]], load: 'unlabeled' })
    plan.push(p)
    cursor = Math.max(cursor, p.range[1])
  }
  if (cursor < w1) plan.push({ id: `gap-${cursor}-${w1}`, range: [cursor, w1], load: 'unlabeled' })
  return plan
}

/** 选择细/宽档位：fracBits 最大者量子最小=窄档；最小者=宽档。契约 policy 可显式指定。 */
export function selectModes(contract) {
  const entries = Object.entries(contract.modes).map(([id, m]) => ({ id, ...m }))
  const byFine = [...entries].sort((a, b) => b.fractionBits - a.fractionBits)
  const byWide = [...entries].sort((a, b) => a.fractionBits - b.fractionBits)
  return {
    fineMode: contract.policy?.fineMode ?? byFine[0].id,
    wideMode: contract.policy?.wideMode ?? byWide[0].id,
    all: Object.fromEntries(entries.map(e => [e.id, e])),
  }
}
