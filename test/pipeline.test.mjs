import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runShift } from '../src/pipeline.mjs'
import { verifySignedConfig } from '../src/signing.mjs'
import { acceptReport } from '../src/report.mjs'
import { generateFreshDataset } from '../src/dataset-gen.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const newVarDir = () => mkdtemp(join(tmpdir(), 'meter-var-'))

const byRequest = reports => Object.fromEntries(reports.filter(r => r.application?.requestId).map(r => [r.application.requestId, r]))
const approx = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`)

test('data/ 自带班次：episode 饱和重建 + 三个申请全部真实办理并通过接收端', { timeout: 90000 }, async () => {
  const varDir = await newVarDir()
  const { reports } = await runShift({ dataDir: join(root, 'data'), varDir, requestIds: 'all', log: () => {} })
  assert.equal(reports.length, 4)
  for (const r of reports) {
    assert.equal(r.receiver.accepted, true, `${r.reportId} 应被接收: ${r.receiver.checks.filter(c => !c.ok).map(c => c.id).join(',')}`)
    assert.equal(verifySignedConfig(r.signedConfig).ok, true)
    assert.equal(r.board.flashReceipt?.verified, true, `${r.reportId} Flash 收据应读回校验`)
  }
  const idx = byRequest(reports)
  const episode = reports.find(r => r.kind === 'board-episode-report')
  assert.ok(episode)
  assert.equal(episode.channels[0].segments[0].slot.counterEnd, 2047)
  assert.equal(episode.channels[0].segments[0].intervalKind, 'lower-bound')
  assert.equal(episode.channels[0].segments[0].boardBoundary.saturated, true)
  assert.equal(episode.degradation.type, 'fine-plus-peak-lowerbound')

  const record = idx.record
  assert.equal(record.status, 'accepted')
  assert.equal(record.policyResolved, 'auto-fine')
  const usage = record.channels.find(c => c.channelId === 'usage')
  approx(usage.total.headline, 5.375)
  assert.equal(usage.total.hi !== null, true)
  // 低载段区间被独立参考带包含
  const lowA = usage.segments.find(s => s.phaseId === 'low-a')
  assert.ok(lowA.interval.lo >= 0.21 - 1e-9 || lowA.interval.lo > 0.2)
  const lowVerdicts = record.validation.verdicts
  assert.ok(lowVerdicts.some(v => v.reference.source === 'contract' && v.reference.start === 17 && v.verdict === 'contained'))
  assert.ok(lowVerdicts.some(v => v.reference.source === 'shift-event' && v.reference.start === 13 && v.verdict === 'contained'))

  const compare = idx.compare
  assert.equal(compare.kind, 'range-comparison-report')
  assert.equal(compare.comparison.runs.length, 2)
  assert.deepEqual(compare.comparison.runs.map(r => r.modeId).sort(), ['1', '2'])
  assert.ok(compare.comparison.fineSegments.length >= 1 && compare.comparison.wideSegments.length >= 1)
  // 两个量程都有板端真实使能证据
  const modes = new Set(compare.board.activations.map(a => a.modeId))
  assert.ok(modes.has('1') && modes.has('2'))
  assert.ok(compare.board.activations.every(a => a.verified))

  const take = idx.take
  assert.equal(take.status, 'accepted-degraded')
  assert.equal(take.degradation.type, 'coarse-total')
  const takeUsage = take.channels.find(c => c.channelId === 'usage')
  approx(takeUsage.total.headline, 5.25) // (1+2+39)/8
  const wideAct = take.board.activations.find(a => a.purpose === 'wide-total')
  assert.ok(wideAct && wideAct.verified && wideAct.actualReadback === 2)

  // 报告确实落盘且可被重新校验
  const files = await readdir(join(varDir, 'reports'))
  assert.equal(files.length, 4)
  for (const f of files) {
    const stored = JSON.parse(await readFile(join(varDir, 'reports', f), 'utf8'))
    assert.equal(acceptReport(stored).accepted, true)
  }
})

test('data2/ 大动态窗口：细档+峰下界 与 宽档总量 两种降级均经板端启用后被接收', { timeout: 90000 }, async () => {
  const varDir = await newVarDir()
  const { reports } = await runShift({ dataDir: join(root, 'data2'), varDir, requestIds: 'all', log: () => {} })
  assert.equal(reports.length, 4)
  for (const r of reports) {
    assert.equal(r.receiver.accepted, true, `${r.reportId}: ${r.receiver.checks.filter(c => !c.ok).map(c => `${c.id}:${c.detail}`).join(' | ')}`)
    assert.equal(r.board.flashReceipt?.verified, true)
  }
  const idx = byRequest(reports)

  const fineLower = idx['fine-lower']
  assert.equal(fineLower.status, 'accepted-degraded')
  assert.equal(fineLower.degradation.type, 'fine-plus-peak-lowerbound')
  const fu = fineLower.channels.find(c => c.channelId === 'usage')
  assert.equal(fu.total.hi, null) // 大峰只有下界
  approx(fu.total.lo, 31.49375, 1e-4)
  const peak = fu.segments.find(s => s.phaseId === 'peak')
  assert.equal(peak.intervalKind, 'lower-bound')
  assert.equal(peak.slot.counterEnd, 2047)
  assert.equal(peak.boardBoundary.saturated, true)
  assert.equal(peak.slot.firstClampSeq, 30)
  const low = fu.segments.find(s => s.phaseId === 'low')
  assert.equal(low.slot.counterEnd, 32) // 0.5 U 细档
  const medium = fu.segments.find(s => s.phaseId === 'medium')
  assert.equal(medium.slot.counterEnd, 456) // 7.125 U
  // 参考只覆盖低段/中载，大峰 [25,39) 是本核自己测量的未见证区间
  assert.deepEqual(fineLower.validation.witnessCoverage.unwitnessedRanges, [[25, 39]])
  assert.ok(fineLower.validation.verdicts.every(v => v.verdict !== 'conflict'))
  // 细档使能证据（真实回读 mode=1）
  assert.ok(fineLower.board.activations.some(a => String(a.modeId) === '1' && a.verified && a.actualReadback === 1))

  const wide = idx['wide-total']
  assert.equal(wide.status, 'accepted-degraded')
  assert.equal(wide.degradation.type, 'coarse-total')
  const wu = wide.channels.find(c => c.channelId === 'usage')
  assert.equal(wu.total.hi !== null, true)
  approx(wu.total.headline, 84.5) // 338/4，宽档保住峰值
  assert.equal(wu.segments.find(s => s.phaseId === 'low').slot.counterEnd, 0) // 低增量没入 Q2 噪声
  assert.equal(wu.segments.find(s => s.phaseId === 'peak').slot.counterEnd, 309)
  const wideAct = wide.board.activations.find(a => a.purpose === 'wide-total')
  assert.ok(wideAct.verified && wideAct.actualReadback === 2)

  const compare = idx.compare
  assert.equal(compare.comparison.runs.length, 2)
  assert.ok(compare.comparison.validationWide.verdicts.length >= 2)
  // 比较报告同时留下两种量程的完整段与各自参考结论
  assert.ok(compare.comparison.fineSegments.some(s => s.intervalKind === 'lower-bound'))
  assert.ok(compare.comparison.wideSegments.every(s => s.intervalKind === 'bounded'))
})

test('另一份全新生成的 overflow 核数据集也能真实办理（新核溢出标志+重建+后续申请链路）', { timeout: 90000 }, async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'meter-fresh-'))
  const dataDir = join(tmp, 'ds-overflow')
  const varDir = join(tmp, 'var')
  await generateFreshDataset(dataDir, { seed: 20261208, coreKind: 'overflow', rounding: 'trunc' })
  const { dataset, reports } = await runShift({ dataDir, varDir, requestIds: 'all', log: () => {} })
  assert.equal(dataset.contract.accumulator.kind, 'overflow')
  assert.equal(dataset.contract.rounding, 'trunc')
  assert.ok(Object.hasOwn(dataset.boardSpec.regs, 'overflow'))
  assert.ok(Object.hasOwn(dataset.boardSpec.regs, 'overflowCount'))
  for (const r of reports) {
    assert.equal(r.receiver.accepted, true, `${r.reportId}: ${r.receiver.checks.filter(c => !c.ok).map(c => c.id).join(',')}`)
  }
  const serialized = JSON.stringify(reports)
  assert.ok(serialized.includes('bounded-reconstructed'), '新核溢出段应经标志+回绕计数重建为有界区间')
  assert.ok(serialized.includes('overflow-reconstructed') || serialized.includes('wrap-plus-overflow-count'))
  const idx = byRequest(reports)
  assert.ok(idx['fresh-coarse'])
  assert.equal(idx['fresh-coarse'].degradation?.type, 'coarse-total')
})
