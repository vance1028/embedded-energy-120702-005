// 测量报告的组装、接收端校验与本地持久化。
// 接收端是“提交测量报告的服务”的闸门：签名链、段合计区间审计、降级的板端生效证据、
// 参考见证一致性都在此复核；任何“凑有利端点”或未启用即生效的降级都被拒绝。

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { auditTotal, sumIntervals } from './interval.mjs'
import { verifySignedConfig } from './signing.mjs'
import { STATUS_CODE } from './board-link.mjs'

export const REPORT_SCHEMA = 'meter-report/1'

/** 把一个已执行 slot 组装为报告段（区间口径与 references.slotInterval 保持一致）。 */
export function buildSegment({ slot, phase = null, timing, boardBoundary = null, note = '' }) {
  const q = slot.quantum
  let interval
  let intervalKind
  let point
  if (slot.saturated) {
    // 老核饱和：计数器钉在 max 且锁存证实钳位 -> 仅单侧证据下界，时间基取保守 kLo
    point = slot.counterEnd * q
    interval = { lo: point * timing.kLo, hi: null }
    intervalKind = 'lower-bound'
  } else if (slot.overflow) {
    // 新核溢出：由重建结果给有界区间（pipeline 传入 reconstructed 时挂在 slot._reconstructed）
    const rec = slot._reconstructed ?? null
    const center = rec ? rec.reconstructed * q : slot.counterEnd * q
    const half = slot.samples * (slot.rounding === 'trunc' ? 1 : 0.5) * q
    point = center
    interval = { lo: (center - half) * timing.kLo, hi: (center + half) * timing.kHi }
    intervalKind = rec ? 'bounded-reconstructed' : 'bounded-overflow-ambiguous'
  } else {
    point = slot.counterEnd * q
    const half = slot.samples * (slot.rounding === 'trunc' ? 1 : 0.5) * q
    interval = { lo: (point - half) * timing.kLo, hi: (point + half) * timing.kHi }
    intervalKind = 'bounded'
  }
  const quantization = {
    rounding: slot.rounding,
    quantum: q,
    samples: slot.samples,
    perSampleBoundCounts: slot.rounding === 'trunc' ? 1 : 0.5,
    halfWidthPhysical: slot.samples * (slot.rounding === 'trunc' ? 1 : 0.5) * q,
    exactResidualCounts: slot.residualCounts,
    exactResidualPhysical: slot.residualCounts * q,
  }
  const timeBase = {
    intervalUs: [timing.tLo, timing.tHi],
    nominalUs: timing.nominalUs,
    kRange: [timing.kLo, timing.kHi],
    durationUsForSlots: timing.durationUs,
    relativeTolerance: timing.relativeTolerance,
  }
  return {
    segmentId: slot.slotId + (phase ? `#${phase.id}` : ''),
    channelId: slot.channelId,
    phaseId: phase?.id ?? null,
    load: phase?.load ?? null,
    range: slot.range,
    configId: slot.configId,
    modeId: slot.modeId,
    modeFractionBits: slot.fractionBits,
    activationId: slot.activationId,
    intervalKind,
    point,
    interval,
    uncertainty: { quantization, timeBase },
    slot: {
      slotId: slot.slotId,
      seqRange: slot.seqRange,
      samples: slot.samples,
      counterEnd: slot.counterEnd,
      registerBits: slot.registerBits ?? null,
      saturated: slot.saturated,
      overflow: slot.overflow,
      clampCount: slot.clampCount,
      firstClampSeq: slot.firstClampSeq,
      firstOverflowSeq: slot.firstOverflowSeq,
      overflowCount: slot.overflowCount,
      continuousCounter: slot.continuousCounter ?? null,
      roundedSum: slot.roundedSum,
    },
    boardBoundary,
    note,
  }
}

export function buildChannelReport({ channelId, role, segments }) {
  const total = sumIntervals(segments.map(s => s.interval))
  const headline = segments.reduce((acc, s) => acc + (s.point ?? 0), 0)
  const kind = total.hi === null ? 'lower-bound' : total.lo === null ? 'upper-bound' : 'bounded'
  return { channelId, role: role ?? channelId, segments, total: { ...total, kind, headline } }
}

/**
 * 接收端校验报告。返回 { accepted, status, checks }，不抛异常（格式错误除外由调用方处理）。
 * status: accepted | accepted-degraded | accepted-with-warnings | rejected
 */
export function acceptReport(report) {
  const checks = []
  const check = (id, ok, detail = '') => checks.push({ id, ok, detail })

  if (!report || report.schema !== REPORT_SCHEMA) {
    return { accepted: false, status: 'rejected', checks: [{ id: 'schema', ok: false, detail: `schema 应为 ${REPORT_SCHEMA}` }] }
  }
  check('schema', true, report.schema)

  // 1) 已签配置链
  const sig = verifySignedConfig(report.signedConfig)
  for (const c of sig.checks) check(`config-${c.id}`, c.ok, c.detail)
  const configOk = sig.ok
  if (report.signedConfig?.configId !== report.configId) {
    check('config-id-link', false, `report.configId=${report.configId} 与签名清单 ${report.signedConfig?.configId} 不一致`)
  } else check('config-id-link', true)

  // 2) 段合计区间审计（防有利端点拼凑）
  let auditOk = true
  for (const ch of report.channels ?? []) {
    const audit = auditTotal(ch.segments, ch.total)
    check(`interval-audit:${ch.channelId}`, audit.ok, audit.ok ? '段区间确定性相加等于频道合计' : audit.differences.join('; '))
    if (!audit.ok) auditOk = false
    for (const seg of ch.segments) {
      if (seg.configId !== report.configId) {
        check(`segment-config:${seg.segmentId}`, false, '段引用的 configId 与报告已签配置不一致')
        auditOk = false
      }
    }
  }

  // 3) 板端使能证据：每个段的 activationId 必须对应一条 verified 使能
  const activations = new Map((report.board?.activations ?? []).map(a => [a.activationId, a]))
  let enableOk = true
  for (const ch of report.channels ?? []) {
    for (const seg of ch.segments) {
      const ev = activations.get(seg.activationId)
      const ok = ev && ev.verified === true && ev.effective === true && String(ev.modeId) === String(seg.modeId)
      check(`enable:${seg.segmentId}`, !!ok, ok ? `档位 ${seg.modeId} 已经板端回读生效` : `段 ${seg.segmentId} 的档位 ${seg.modeId} 缺少匹配的真实使能证据`)
      if (!ok) enableOk = false
      if (seg.boardBoundary && typeof seg.boardBoundary.boot !== 'number') {
        check(`boundary:${seg.segmentId}`, false, '读回边界缺少 boot/tick 现场')
        enableOk = false
      }
    }
  }

  // 4) 降级闸门
  const deg = report.degradation ?? null
  let degradationOk = true
  let status = 'accepted'
  if (deg) {
    const quality = report.signedConfig?.contract?.quality ?? {}
    const activationsAll = report.board?.activations ?? []
    const activationForMode = modeId => activationsAll.find(a => a.verified === true && a.effective === true && String(a.modeId) === String(modeId))
    if (deg.type === 'coarse-total') {
      status = 'accepted-degraded'
      const wideActivation = activationForMode(deg.wideModeId) ?? activationsAll.find(a => a.purpose === 'wide-total' && a.verified)
      const ok = !!wideActivation && quality.coarsePermitted === true
      check('degradation-coarse-gate', ok, ok ? `宽档（mode=${deg.wideModeId ?? wideActivation?.modeId}）总量降级已经板端回读生效且契约允许 coarse` : '宽档降级缺少板端生效证据或契约未允许 coarse')
      degradationOk = ok
    } else if (deg.type === 'fine-plus-peak-lowerbound') {
      status = 'accepted-degraded'
      const fineActivation = activationForMode(deg.fineModeId) ?? activationsAll.find(a => a.purpose === 'fine-low' && a.verified)
      const hasLowerSegment = (report.channels ?? []).some(ch => ch.segments.some(s => s.intervalKind === 'lower-bound' && s.boardBoundary?.saturated))
      const ok = !!fineActivation && hasLowerSegment && quality.lowerBoundPermitted === true
      check('degradation-lower-gate', ok, ok ? `细档（mode=${deg.fineModeId ?? fineActivation?.modeId}）低段已生效，大峰饱和下界有真实读回锁存证据且契约允许 lowerBound` : '细档+峰下界降级缺少使能/饱和读回证据或契约未允许')
      degradationOk = ok
    } else if (deg.type === 'range-comparison') {
      status = 'accepted'
      const modes = new Set((report.board?.activations ?? []).filter(a => a.verified).map(a => String(a.modeId)))
      const ok = modes.size >= 2
      check('comparison-gate', ok, ok ? '两个量程均经板端真实使能后比较' : '量程比较缺少两个已生效档位')
      degradationOk = ok
    } else {
      check('degradation-type', false, `未知降级类型 ${deg.type}`)
      degradationOk = false
    }
  }

  // 5) 参考见证校验块必须存在且结论可追溯
  const val = report.validation
  if (!val || !Array.isArray(val.verdicts)) {
    check('reference-validation', false, '缺少参考见证检验结论')
  } else {
    check('reference-validation', true, `${val.verdicts.length} 条见证结论；usable=${val.referenceUsableAsValidation}`)
    if (val.referenceUsableAsValidation && !val.verdicts.some(v => v.usable)) {
      check('reference-usable-claim', false, '报告声称参考可作主量程校验但无 usable 结论')
    } else check('reference-usable-claim', true)
    const conflicts = val.verdicts.filter(v => v.verdict === 'conflict')
    if (conflicts.length) check('reference-conflicts', false, `${conflicts.length} 条参考区间冲突，需人工复核`)
    else check('reference-conflicts', true, '无参考区间冲突')
  }

  // 6) 追溯链与波形来源
  const traceSteps = (Array.isArray(report.trace) ? report.trace.length : 0)
    + (Array.isArray(report.board?.trace) ? report.board.trace.length : 0)
  check('trace', Array.isArray(report.trace) && report.trace.length >= 2 && traceSteps >= 5,
    `报告 trace ${report.trace?.length ?? 0} 步 + 板端链路 trace ${report.board?.trace?.length ?? 0} 步`)
  check('waveform-provenance', !!report.waveform?.sha256 && Array.isArray(report.waveform?.channels), '波形来源与哈希齐全')

  const hardOk = configOk && auditOk && enableOk && degradationOk
  const hasConflict = checks.some(c => c.id === 'reference-conflicts' && !c.ok)
  if (!hardOk) {
    return { accepted: false, status: 'rejected', checks }
  }
  if (hasConflict && status === 'accepted') status = 'accepted-with-warnings'
  return { accepted: true, status, checks }
}

export function statusCodeFor(status) {
  return STATUS_CODE[status] ?? 0
}

/** 本地报告/申请存储（JSON 文件，按 id 命名）。 */
export class JsonStore {
  constructor(dir, subdir) {
    this.dir = join(dir, subdir)
  }

  async #ensure() { await mkdir(this.dir, { recursive: true }) }

  async put(id, object) {
    await this.#ensure()
    const path = join(this.dir, `${id}.json`)
    await writeFile(path, JSON.stringify(object, null, 2) + '\n', 'utf8')
    return path
  }

  async get(id) {
    try {
      return JSON.parse(await readFile(join(this.dir, `${id}.json`), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }

  async list() {
    await this.#ensure()
    const files = await readdir(this.dir)
    const items = []
    for (const f of files) {
      if (!f.endsWith('.json')) continue
      try { items.push(JSON.parse(await readFile(join(this.dir, f), 'utf8'))) } catch { /* 跳过损坏文件 */ }
    }
    return items.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
  }
}

export class ReportStore extends JsonStore {
  constructor(varDir) { super(varDir, 'reports') }
}
export class ApplicationStore extends JsonStore {
  constructor(varDir) { super(varDir, 'applications') }
}
