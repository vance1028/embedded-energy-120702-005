// 办理流水线：把“一份数据目录 + 一个测量申请”真实走完
//   加载契约/波形 -> 签名配置 -> 板端使能（回读生效）-> 按相位分段、逐样点定点积分
//   （逐点镜像 counter、读回边界对账、在途前沿）-> 区间/量化/时基不确定度 ->
//   参考见证检验 -> 组装报告 -> 接收端校验 -> 本地存储 + 板端 Flash 收据。
// CLI 与 HTTP 服务共用本模块。

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { loadDataset, allReferences } from './dataset.mjs'
import { Signer, canonicalJson } from './signing.mjs'
import { ReportStore, ApplicationStore, acceptReport } from './report.mjs'
import { BoardLink, buildReceipt } from './board-link.mjs'
import { spawnBoard } from './board-client.mjs'
import {
  runSlot, ProcessingFrontier, segmentPlanByPhases, selectModes, saturationAnchor, reconstructOverflow,
} from './core.mjs'
import { timingBand } from './interval.mjs'
import { validateReferences } from './references.mjs'
import { buildSegment, buildChannelReport, REPORT_SCHEMA, statusCodeFor } from './report.mjs'
import { makeId } from './util.mjs'

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** 从板端 RAM 按 contract.waveform 描述读取原始码流（无 waveform.json 时的来源路径）。 */
export async function readRamWaveform(link, contract, boardSpec) {
  const desc = contract.waveform ?? { offset: 0, encoding: 'u16le', count: Math.floor(boardSpec.ram / 2) }
  const countBytes = desc.count ? desc.count * 2 : (desc.bytes ?? boardSpec.ram - desc.offset)
  const buf = await link.readRam(desc.offset ?? 0, countBytes)
  const codes = []
  for (let i = 0; i + 1 < buf.length; i += 2) codes.push(buf.readUInt16LE(i))
  return { codes, descriptor: desc, bytes: buf }
}

/** 决定申请的办理策略。 */
export function resolvePolicy(request, override) {
  if (override && override !== 'auto') return override
  if (request.policy) return request.policy
  if (request.id === 'compare') return 'comparison'
  if (request.acceptCoarse && !request.minQuantum) return 'coarse-total'
  if (request.minQuantum) return 'auto-fine'
  if (request.acceptLower) return 'fine-lower'
  return 'auto-fine'
}

export class MeterRunner {
  /**
   * @param {object} opts
   * @param {object} opts.dataset loadDataset 的结果
   * @param {string} opts.varDir 运行时产物目录
   * @param {Signer} opts.signer
   * @param {BoardLink} opts.link 已连接的板联调层
   * @param {ReportStore} [opts.reportStore]
   * @param {ApplicationStore} [opts.appStore]
   * @param {Function} [opts.log]
   */
  constructor({ dataset, varDir, signer, link, reportStore, appStore, log = () => {} }) {
    this.dataset = dataset
    this.varDir = varDir
    this.signer = signer
    this.link = link
    this.reportStore = reportStore ?? new ReportStore(varDir)
    this.appStore = appStore ?? new ApplicationStore(varDir)
    this.log = log
    this.modes = selectModes(dataset.contract)
    this.signedConfig = signer.signConfig(dataset.contract)
  }

  /** 波形通道码：优先 waveform.json 主通道并经板端 RAM 暂存/读回；否则直接读 RAM。 */
  async obtainPrimaryCodes(primaryChannelId) {
    const { dataset, link } = this
    const wf = dataset.waveform
    if (wf && wf.channels.length > 0) {
      const channel = wf.channels.find(c => c.id === primaryChannelId) ?? wf.channels[0]
      // 主通道经板卡 RAM 真实过一遍：写入 -> 读回 -> 以读回码作为积分输入
      const staged = await link.stageU16Channel(channel.codes, { offset: dataset.contract.waveform?.ramOffset ?? 0 })
      return {
        channel,
        codes: staged.codes, // u16 位模式；本项目合成码均为非负 Q 码
        source: 'board-ram-readback-after-stage',
        ramEvidence: staged.evidence,
        waveformSha: sha256Text(canonicalJson(wf)),
      }
    }
    const ram = await readRamWaveform(link, dataset.contract, dataset.boardSpec)
    const signed = dataset.contract.input.signed
    const codes = signed ? ram.codes.map(c => (c >= 2 ** 15 ? c - 2 ** 16 : c)) : ram.codes
    return {
      channel: { id: dataset.contract.waveform?.primaryChannel ?? 'ram-channel', role: 'ram-samples', codes },
      codes,
      source: 'board-ram-initial-image',
      ramEvidence: { descriptor: ram.descriptor, readBytes: ram.bytes.length, sha256: sha256Text(ram.bytes) },
      waveformSha: sha256Text(ram.bytes),
    }
  }

  /** 其余通道直接取自 waveform.json（同来件顺序对齐）。 */
  otherChannels(primaryId) {
    return (this.dataset.waveform?.channels ?? []).filter(c => c.id !== primaryId)
  }

  /**
   * 在指定档位下，按相位段执行一个频道的全部 slot。
   * 返回 { segments, slots, activations:[] }，并完成板端使能/武装/镜像/读回对账。
   */
  async runModeChannels({ modeId, purpose, window, channelIds, primaryId, activationPrefix, trace }) {
    const mode = this.modes.all[modeId]
    if (!mode) throw new Error(`契约中不存在档位 ${modeId}`)
    const activationId = makeId('act')
    const activation = await this.link.enableMode({
      modeId, mode, activationId, note: `purpose=${purpose} window=${JSON.stringify(window)}`,
    })
    activation.purpose = purpose
    const activations = [activation]
    const phases = this.dataset.waveform?.phases ?? []
    const plan = segmentPlanByPhases(window, phases)
    const allSegments = []
    const allSlots = []
    const anchors = []

    for (const channelId of channelIds) {
      const obtained = channelId === primaryId ? this._primaryCache : this._channelCache.get(channelId)
      if (!obtained) throw new Error(`通道 ${channelId} 未准备`)
      const codes = obtained.codes
      for (const phase of plan) {
        const slotId = makeId('slot')
        await this.link.armSlot({ slotId, windowSeq: phase.range[0] })
        const frontier = new ProcessingFrontier(phase.range[0])
        const timing = timingBand(this.dataset.contract.intervalUs, phase.range[1] - phase.range[0])
        let lastMirror = null
        const slot = await runSlot({
          contract: this.dataset.contract,
          mode, modeId, channelId, codes,
          range: phase.range, activationId, configId: this.signedConfig.configId, slotId, frontier,
          onStep: async (step, acc) => {
            lastMirror = await this.link.mirrorCounter(step.accValue, step.seq)
            if (step.clamped && this.link.hasRegister('saturated')) {
              await this.link.client.regWrite('saturated', 1)
            }
            if (step.overflow && this.link.hasRegister('overflow')) {
              await this.link.client.regWrite('overflow', 1)
              if (this.link.hasRegister('overflowCount')) {
                await this.link.client.regWrite('overflowCount', acc.overflowCount ?? 0)
              }
            }
            frontier.ack(step.seq)
          },
        })
        // 真实读回边界 + 与核账本对账
        const boardBoundary = await this.link.readBoundary({ slotId })
        const counterMatch = boardBoundary.counter === slot.counterEnd
        const latchMatch = !!boardBoundary.saturated === !!slot.saturated
        if (!counterMatch) {
          throw new Error(`板端 counter 读回 ${boardBoundary.counter} 与核槽 ${slot.counterEnd} 不一致（${slotId}）`)
        }
        if (!latchMatch) {
          throw new Error(`饱和锁存读回 ${boardBoundary.saturated} 与核状态 ${slot.saturated} 不一致（${slotId}）`)
        }
        if (slot.overflow) {
          // 新核：独立溢出标志 + 回绕计数 + 寄存器位模式在真实读回边界对账，重建连续数
          const bits = this.dataset.contract.accumulator.bits ?? 12
          if (this.link.hasRegister('overflowCount') && boardBoundary.overflowCount !== slot.overflowCount) {
            throw new Error(`溢出回绕计数读回 ${boardBoundary.overflowCount} 与核账本 ${slot.overflowCount} 不一致（${slotId}）`)
          }
          if (boardBoundary.counter !== slot.registerBits) {
            throw new Error(`溢出寄存器位模式读回 ${boardBoundary.counter} 与核 ${slot.registerBits} 不一致（${slotId}）`)
          }
          slot._reconstructed = reconstructOverflow(slot, bits)
          trace.push({ step: 'overflow-reconstructed', slotId, reconstructed: slot._reconstructed.reconstructed, method: slot._reconstructed.method })
        }
        if (!frontier.drained) throw new Error(`槽 ${slotId} 存在未确认在途样点`)
        await this.link.advance(phase.range[1] - phase.range[0])
        const segment = buildSegment({ slot, phase, timing, boardBoundary })
        segment.reconcile = { counterMatch, latchMatch, lastMirror }
        allSegments.push(segment)
        allSlots.push(slot)
        if (slot.saturated) {
          anchors.push(saturationAnchor(slot, {
            counter: boardBoundary.counter, saturated: boardBoundary.saturated,
            boot: boardBoundary.boot, tick: boardBoundary.tick, at: boardBoundary.at,
          }))
        }
        trace.push({ step: 'slot-committed', slotId, channelId, phase: phase.id, range: phase.range, modeId, counter: slot.counterEnd, saturated: slot.saturated, overflow: slot.overflow, counterMatch, latchMatch })
      }
    }
    return { segments: allSegments, slots: allSlots, activations, anchors, plan }
  }

  /** 办理一个申请并生成/存储报告。 */
  async runRequest(request, { policyOverride = null, applicationId = null } = {}) {
    const dataset = this.dataset
    const policy = resolvePolicy(request, policyOverride)
    const window = request.window
    const trace = []
    trace.push({ step: 'application-received', requestId: request.id, at: request.at, window, policy, receivedAt: new Date().toISOString() })

    // 准备主通道（板端 RAM 中介）与其余通道
    const primaryId = dataset.contract.waveform?.primaryChannel
      ?? dataset.waveform?.channels?.[0]?.id ?? 'usage'
    this._primaryCache = await this.obtainPrimaryCodes(primaryId)
    this._channelCache = new Map()
    for (const ch of this.otherChannels(primaryId)) {
      this._channelCache.set(ch.id, { channel: ch, codes: ch.codes, source: 'waveform.json', waveformSha: this._primaryCache.waveformSha })
    }
    const channelIds = [primaryId, ...this.otherChannels(primaryId).map(c => c.id)]

    const appId = applicationId ?? makeId('app')
    const appRecord = {
      applicationId: appId,
      schema: 'meter-application/1',
      requestId: request.id,
      source: request._source ?? 'shift.json#requests',
      at: request.at ?? null,
      window,
      minQuantum: request.minQuantum ?? null,
      acceptLower: !!request.acceptLower,
      acceptCoarse: !!request.acceptCoarse,
      policyRequested: policyOverride ?? request.policy ?? null,
      policyResolved: policy,
      dataDir: dataset.dataDir,
      basedOnReportId: request.basedOnReportId ?? null,
      status: 'running',
      createdAt: new Date().toISOString(),
    }
    await this.appStore.put(appId, appRecord)

    let report
    if (policy === 'coarse-total') {
      report = await this.#buildPolicyReport({
        request, appRecord, policy, primaryId,
        runs: [await this.runModeChannels({ modeId: this.modes.wideMode, purpose: 'wide-total', window, channelIds, primaryId, trace })],
        primaryModeId: this.modes.wideMode,
        degradation: { type: 'coarse-total', wideModeId: this.modes.wideMode, fineModeId: this.modes.fineMode, permittedBy: 'contract.quality.coarsePermitted', requiresBoardEnable: true },
        trace,
      })
    } else if (policy === 'comparison') {
      const fineRun = await this.runModeChannels({ modeId: this.modes.fineMode, purpose: 'fine-comparison', window, channelIds, primaryId, trace })
      const wideRun = await this.runModeChannels({ modeId: this.modes.wideMode, purpose: 'wide-comparison', window, channelIds, primaryId, trace })
      const fineDegraded = fineRun.segments.some(s => s.intervalKind === 'lower-bound')
      report = await this.#buildPolicyReport({
        request, appRecord, policy, primaryId,
        runs: [fineRun],
        comparisonRuns: [
          this.#summarizeRun(fineRun, this.modes.fineMode, 'fine'),
          this.#summarizeRun(wideRun, this.modes.wideMode, 'wide'),
        ],
        comparisonFull: { fine: fineRun, wide: wideRun },
        primaryModeId: this.modes.fineMode,
        degradation: fineDegraded
          ? { type: 'fine-plus-peak-lowerbound', fineModeId: this.modes.fineMode, wideModeId: this.modes.wideMode, permittedBy: 'contract.quality.lowerBoundPermitted', requiresBoardEnable: true, embeddedWideComparison: true }
          : { type: 'range-comparison', fineModeId: this.modes.fineMode, wideModeId: this.modes.wideMode, requiresBoardEnable: true },
        extraActivations: wideRun.activations,
        trace,
      })
    } else {
      // auto-fine / fine-lower / fine-full：先跑细档；若出现饱和段则报告降级为细档+峰下界
      const fineRun = await this.runModeChannels({ modeId: this.modes.fineMode, purpose: 'fine-low', window, channelIds, primaryId, trace })
      const degraded = fineRun.segments.some(s => s.intervalKind === 'lower-bound')
      const forceFineFull = policy === 'fine-full'
      report = await this.#buildPolicyReport({
        request, appRecord, policy, primaryId,
        runs: [fineRun],
        primaryModeId: this.modes.fineMode,
        degradation: degraded && !forceFineFull
          ? { type: 'fine-plus-peak-lowerbound', fineModeId: this.modes.fineMode, wideModeId: this.modes.wideMode, permittedBy: 'contract.quality.lowerBoundPermitted', requiresBoardEnable: true }
          : null,
        trace,
      })
    }

    // 接收端校验
    const verdict = acceptReport(report)
    report.receiver = verdict
    if (!verdict.accepted) {
      appRecord.status = 'rejected'
      appRecord.verdict = verdict
      await this.appStore.put(appId, appRecord)
      throw new Error(`报告 ${report.reportId} 未通过接收端校验:\n  - ` + verdict.checks.filter(c => !c.ok).map(c => `${c.id}: ${c.detail}`).join('\n  - '))
    }
    report.status = verdict.status
    await this.reportStore.put(report.reportId, report)
    appRecord.status = 'accepted'
    appRecord.reportId = report.reportId
    appRecord.reportStatus = verdict.status
    await this.appStore.put(appId, appRecord)

    // 板端 Flash 收据（真实擦写读回）
    try {
      const total0 = report.channels[0]?.total ?? { lo: null, hi: null }
      const receiptBuffer = buildReceipt({
        reportId: report.reportId,
        configId: report.configId,
        statusCode: statusCodeFor(verdict.status),
        totalLo: total0.lo,
        totalHi: total0.hi,
      })
      report.board.flashReceipt = await this.link.persistReceipt(receiptBuffer)
    } catch (error) {
      report.board.flashReceipt = { ok: false, error: error.message }
      trace.push({ step: 'flash-receipt-failed', error: error.message })
    }
    // 收据写入后把结果补进报告文件
    await this.reportStore.put(report.reportId, report)
    trace.push({ step: 'report-stored', reportId: report.reportId, status: verdict.status })
    return report
  }

  #summarizeRun(run, modeId, label) {
    const byChannel = new Map()
    for (const seg of run.segments) {
      if (!byChannel.has(seg.channelId)) byChannel.set(seg.channelId, [])
      byChannel.get(seg.channelId).push(seg)
    }
    return {
      label, modeId,
      activationIds: run.activations.map(a => a.activationId),
      anchors: run.anchors,
      channels: [...byChannel.entries()].map(([channelId, segments]) => buildChannelReport({ channelId, segments })),
    }
  }

  async #buildPolicyReport({ request, appRecord, policy, runs, primaryModeId, primaryId, degradation, comparisonRuns = null, comparisonFull = null, extraActivations = [], trace }) {
    const dataset = this.dataset
    const primary = runs[0]
    const activations = runs.flatMap(r => r.activations).concat(extraActivations)
    const anchors = runs.flatMap(r => r.anchors ?? [])

    // 按频道组装段合计
    const channelIds = [...new Set(primary.segments.map(s => s.channelId))]
    const channels = channelIds.map(channelId => {
      const segments = primary.segments.filter(s => s.channelId === channelId)
      const ch = dataset.waveform?.channels?.find(c => c.id === channelId)
      return buildChannelReport({ channelId, role: ch?.role ?? channelId, segments })
    })

    // 参考见证检验：参考区间针对被计量的主频道（usage）；逐频道各算一份，顶层挂主频道结论。
    const timing0 = timingBand(dataset.contract.intervalUs, 1)
    const validationForChannel = channelId => validateReferences({
      slotIntervals: primary.segments
        .filter(s => s.channelId === channelId)
        .map(s => ({ range: s.range, interval: s.interval, segmentId: s.segmentId })),
      references: allReferences(dataset),
      window: request.window,
      mainModeId: primaryModeId,
      timing: timing0,
    })
    const mainChannelId = channelIds.includes(primaryId) ? primaryId : channelIds[0]
    const validation = validationForChannel(mainChannelId)
    const validationsByChannel = Object.fromEntries(channelIds.map(id => [id, validationForChannel(id)]))

    const inspect = await this.link.inspect().catch(error => ({ error: error.message }))
    const reportId = makeId('rpt')
    const report = {
      schema: REPORT_SCHEMA,
      reportId,
      kind: policy === 'comparison' ? 'range-comparison-report' : 'measurement-report',
      createdAt: new Date().toISOString(),
      dataDir: dataset.dataDir,
      application: {
        applicationId: appRecord.applicationId,
        requestId: request.id,
        source: request._source ?? 'shift.json#requests',
        fieldAt: request.at ?? null,
        window: request.window,
        minQuantum: request.minQuantum ?? null,
        acceptLower: !!request.acceptLower,
        acceptCoarse: !!request.acceptCoarse,
      },
      policyResolved: policy,
      configId: this.signedConfig.configId,
      signedConfig: this.signedConfig,
      waveform: {
        source: this._primaryCache.source,
        sha256: this._primaryCache.waveformSha,
        channels: this.dataset.waveform?.channels?.map(c => c.id) ?? [this._primaryCache.channel.id],
        sampleCount: this._primaryCache.codes.length,
        ramCrossCheck: this._primaryCache.ramEvidence,
      },
      board: {
        endpoint: this.link.client.socket.remoteAddress ? `${this.link.client.socket.remoteAddress}:${this.link.client.socket.remotePort}` : null,
        boot: this.link.client.boot,
        tick: this.link.client.tick,
        inspect,
        activations,
        boundaries: primary.segments.map(s => s.boardBoundary).filter(Boolean),
        continuityAnchors: anchors,
        trace: this.link.trace.filter(e => e.at).slice(-200),
      },
      channels,
      validation,
      validationsByChannel,
      mainChannelId,
      degradation: degradation ?? null,
      continuity: {
        rule: '不同档位激活的原始计数不相减；各有效段以其已签档位 quantum 转为物理区间后按下界之和/上界之和相加；饱和槽以真实读回边界为单侧锚点封账，后续样点进入新 arm 接续槽',
        anchors,
        frontier: '每个槽以 ProcessingFrontier 跟踪样点提交与读回确认；切换档位前 switchBoundary() 要求全部在途样点已确认',
      },
      trace,
    }
    if (comparisonRuns) {
      report.comparison = {
        runs: comparisonRuns,
        recommendation: this.#comparisonRecommendation(comparisonRuns, request),
      }
      // 宽档运行的参考检验也附上（同样只对主计量频道）
      const wideSegs = comparisonFull.wide.segments
      report.comparison.validationWide = validateReferences({
        slotIntervals: wideSegs.filter(s => s.channelId === mainChannelId).map(s => ({ range: s.range, interval: s.interval })),
        references: allReferences(dataset),
        window: request.window,
        mainModeId: this.modes.wideMode,
        timing: timing0,
      })
      // 宽档完整段（含读回边界）留存于报告
      report.comparison.wideSegments = wideSegs
      report.comparison.fineSegments = comparisonFull.fine.segments
    }
    return report
  }

  #comparisonRecommendation(runs, request) {
    const fine = runs.find(r => r.label === 'fine')
    const wide = runs.find(r => r.label === 'wide')
    const fineTotal = fine?.channels?.[0]?.total
    const wideTotal = wide?.channels?.[0]?.total
    const fineSaturated = fine?.anchors?.length > 0
    const minQ = request.minQuantum
    const fineQ = this.modes.all[this.modes.fineMode].quantum
    const wideQ = this.modes.all[this.modes.wideMode].quantum
    const lines = []
    if (minQ && fineQ <= minQ) lines.push(`细档量子 ${fineQ} 满足 minQuantum=${minQ}`)
    if (minQ && wideQ > minQ) lines.push(`宽档量子 ${wideQ} 不满足 minQuantum=${minQ}，低段细粒度需用细档`)
    if (fineSaturated) lines.push('细档在大峰段饱和：整窗细档不可用，应选宽档总量或细低段+峰下界降级')
    else lines.push('细档整窗未饱和，可提供更细分辨率的完整区间')
    lines.push(`宽档合计 ${wideTotal ? `[${wideTotal.lo?.toFixed(4)}, ${wideTotal.hi === null ? '∞' : wideTotal.hi.toFixed(4)}]` : '?'} 保住峰值`)
    return lines.join('；')
  }

  /** 板载 RAM 初始镜像片段办理（data/ 的早段峰饱和重建案例 / data2 的 RAM 全波形路径）。 */
  async runBoardEpisode({ window = null, modeId = null, requestId = 'board-ram-episode' } = {}) {
    const dataset = this.dataset
    const useMode = modeId ?? this.modes.fineMode
    const mode = this.modes.all[useMode]
    const ram = await readRamWaveform(this.link, dataset.contract, dataset.boardSpec)
    let rawWords = ram.codes
    // 初始镜像 RAM 尾部为零填充：裁掉尾部连续零字，得到板载“真实驻留片段”
    let end = rawWords.length
    while (end > 0 && rawWords[end - 1] === 0) end -= 1
    rawWords = rawWords.slice(0, Math.max(1, end))
    const codes = dataset.contract.input.signed ? rawWords.map(c => (c >= 2 ** 15 ? c - 2 ** 16 : c)) : rawWords
    const range = window ?? [0, codes.length]
    const trace = [
      { step: 'episode-start', requestId, source: 'board-ram-initial-image', words: codes.length, range },
      { step: 'ram-readback', offset: ram.descriptor.offset ?? 0, bytes: ram.bytes.length, sha256: sha256Text(ram.bytes) },
    ]
    const activation = await this.link.enableMode({ modeId: useMode, mode, activationId: makeId('act'), note: 'board RAM episode' })
    activation.purpose = 'fine-low'
    trace.push({ step: 'mode-enabled', modeId: useMode, actualReadback: activation.actualReadback, verified: activation.verified })
    const slotId = makeId('slot')
    await this.link.armSlot({ slotId, windowSeq: range[0] })
    const frontier = new ProcessingFrontier(range[0])
    const timing = timingBand(dataset.contract.intervalUs, range[1] - range[0])
    const slot = await runSlot({
      contract: dataset.contract, mode, modeId: useMode, channelId: 'ram', codes, range,
      activationId: activation.activationId, configId: this.signedConfig.configId, slotId, frontier,
      onStep: async (step, acc) => {
        await this.link.mirrorCounter(step.accValue, step.seq)
        if (step.clamped && this.link.hasRegister('saturated')) await this.link.client.regWrite('saturated', 1)
        frontier.ack(step.seq)
      },
    })
    const boardBoundary = await this.link.readBoundary({ slotId })
    if (boardBoundary.counter !== slot.counterEnd) throw new Error('episode 读回对账失败')
    if (slot.overflow) {
      slot._reconstructed = reconstructOverflow(slot, dataset.contract.accumulator.bits ?? 12)
      trace.push({ step: 'overflow-reconstructed', reconstructed: slot._reconstructed.reconstructed })
    }
    trace.push({ step: 'slot-committed', slotId, counter: slot.counterEnd, saturated: slot.saturated, overflow: slot.overflow, firstClampSeq: slot.firstClampSeq, boot: boardBoundary.boot, tick: boardBoundary.tick })
    const phase = { id: 'ram-episode', load: '板载合成样本片段' }
    const segment = buildSegment({ slot, phase, timing, boardBoundary })
    const channel = buildChannelReport({ channelId: 'ram', role: 'board-ram', segments: [segment] })
    const validation = validateReferences({
      slotIntervals: [{ range: segment.range, interval: segment.interval }],
      references: allReferences(dataset), window: range, mainModeId: useMode, timing,
    })
    const degraded = slot.saturated
    const report = {
      schema: REPORT_SCHEMA,
      reportId: makeId('rpt'),
      kind: 'board-episode-report',
      createdAt: new Date().toISOString(),
      dataDir: dataset.dataDir,
      application: { applicationId: makeId('app'), requestId, source: 'bench/initial.bin RAM', window: range },
      policyResolved: 'board-episode',
      configId: this.signedConfig.configId,
      signedConfig: this.signedConfig,
      waveform: { source: 'board-ram-initial-image', sha256: sha256Text(ram.bytes), channels: ['ram'], sampleCount: codes.length, ramEvidence: { offset: ram.descriptor.offset ?? 0, bytes: ram.bytes.length } },
      board: { endpoint: null, boot: this.link.client.boot, tick: this.link.client.tick, inspect: await this.link.inspect().catch(() => null), activations: [activation], boundaries: [boardBoundary], continuityAnchors: slot.saturated ? [saturationAnchor(slot, boardBoundary)] : [], trace: this.link.trace.slice(-100) },
      channels: [channel],
      validation,
      degradation: degraded ? { type: 'fine-plus-peak-lowerbound', fineModeId: useMode, wideModeId: this.modes.wideMode, permittedBy: 'contract.quality.lowerBoundPermitted', requiresBoardEnable: true, episode: true } : null,
      continuity: { rule: 'RAM 片段在真实读回边界封账；饱和锚点用于后续连续数重建，参考仪局部积分不参与本核合计', anchors: slot.saturated ? [saturationAnchor(slot, boardBoundary)] : [] },
      trace,
    }
    const verdict = acceptReport(report)
    report.receiver = verdict
    if (!verdict.accepted) throw new Error('episode 报告校验失败: ' + verdict.checks.filter(c => !c.ok).map(c => c.detail).join('; '))
    report.status = verdict.status
    await this.reportStore.put(report.reportId, report)
    report.board.flashReceipt = await this.link.persistReceipt(buildReceipt({ reportId: report.reportId, configId: report.configId, statusCode: statusCodeFor(verdict.status), totalLo: channel.total.lo, totalHi: channel.total.hi }))
    await this.reportStore.put(report.reportId, report)
    return report
  }
}

/** 高层一键办理：加载目录、启动板卡、依次办理 shift.json 的请求（可选 episode），关闭板卡。 */
export async function runShift({ dataDir, varDir = join(process.cwd(), 'var'), requestIds = 'all', episode = true, log = console.log }) {
  const dataset = await loadDataset(dataDir)
  const signer = Signer.loadOrCreate(varDir)
  const board = await spawnBoard({ dataDir })
  const reports = []
  try {
    const link = new BoardLink(board.client, dataset.boardSpec)
    const runner = new MeterRunner({ dataset, varDir, signer, link, log })
    await link.inspect()
    if (episode) {
      const ep = await runner.runBoardEpisode()
      reports.push(ep)
      log(`[episode] ${ep.reportId} status=${ep.status} total=${JSON.stringify(ep.channels[0].total)}`)
    }
    let requests = dataset.shift.requests
    if (requestIds !== 'all') {
      const want = new Set(Array.isArray(requestIds) ? requestIds : String(requestIds).split(','))
      requests = requests.filter(r => want.has(r.id))
    }
    for (const req of requests) {
      const report = await runner.runRequest({ ...req, _source: 'shift.json#requests' })
      reports.push(report)
      const totals = report.channels.map(c => `${c.channelId}=${fmtTotal(c.total)}`).join(' ')
      log(`[request:${req.id}] ${report.reportId} policy=${report.policyResolved} status=${report.status} ${totals}`)
    }
    return { dataset, reports, boardPort: board.port, varDir }
  } finally {
    await board.close()
  }
}

export function fmtTotal(total) {
  const f = v => v === null ? '∞' : Number(v).toFixed(4)
  return `[${f(total.lo)}, ${f(total.hi)}]${total.kind === 'lower-bound' ? ' (下界)' : ''}`
}

// 供 server 使用：不自行启动板卡时的工厂
export async function createRunnerForDataDir({ dataDir, varDir, link, signer }) {
  const dataset = await loadDataset(dataDir)
  const s = signer ?? Signer.loadOrCreate(varDir)
  return new MeterRunner({ dataset, varDir, signer: s, link })
}
