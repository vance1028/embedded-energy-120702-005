import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { runSlot, ProcessingFrontier, segmentPlanByPhases, selectModes, reconstructOverflow } from '../src/core.mjs'
import { SaturatingAccumulator, OverflowAccumulator } from '../src/fixedpoint.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const contract = JSON.parse(await readFile(join(root, 'data', 'contract.json'), 'utf8'))
const waveform = JSON.parse(await readFile(join(root, 'data', 'waveform.json'), 'utf8'))
const usage = waveform.channels.find(c => c.id === 'usage').codes
const modes = selectModes(contract).all

async function slot(modeId, range, codes = usage, extra = {}) {
  return runSlot({ contract, mode: modes[modeId], modeId, channelId: 'usage', codes, range, activationId: 'test-act', configId: 'cfg_test', ...extra })
}

test('data 板载 RAM 种子片段在老核细档下于 seq=5 饱和到 2047（复现 shift 事件）', async () => {
  const s = await slot('1', [0, 8])
  assert.equal(s.counterEnd, 2047)
  assert.equal(s.saturated, true)
  assert.equal(s.firstClampSeq, 5)
  assert.equal(s.preClampValue, 2216)
  assert.ok(Math.abs(s.counterEnd / 256 - 7.99609375) < 1e-12)
})

test('data 关键参考计数锚点：低段 64、主窗宽档 39、尾延 49、申请窗细档 1376', async () => {
  assert.equal((await slot('1', [13, 17])).counterEnd, 64)   // 0.25 ∈ [0.21,0.28]
  assert.equal((await slot('1', [17, 21])).counterEnd, 64)
  const wide = await slot('2', [21, 39])
  assert.equal(wide.counterEnd, 39)                          // 4.875 ∈ [4.7,5.1]
  assert.ok(Math.abs(wide.counterEnd / 8 - 4.875) < 1e-12)
  assert.equal((await slot('2', [21, 48])).counterEnd, 49)   // 6.125（at=48 读数）
  const fine = await slot('1', [13, 39])
  assert.equal(fine.counterEnd, 1376)                        // 5.375，未饱和
  assert.equal(fine.saturated, false)
  assert.equal((await slot('2', [13, 39])).counterEnd, 42)
})

test('舍入残差被精确记录：主拱包全为 8 的倍数，Q6->Q3 零残差', async () => {
  const s = await slot('2', [21, 39])
  assert.equal(s.residualCounts, 0)
  assert.equal(s.zNumerator, 312)   // Σ c
  assert.equal(s.zDenominator, 8)  // 2^(fi-fm)
  assert.equal(s.zNumerator / s.zDenominator, 39) // 转换前 Q3 计数和
  // 含半整数 ties-even 的尾段残差可追溯
  const tail = await slot('2', [39, 48])
  assert.equal(tail.roundedSum, 10)
  assert.ok(Number.isFinite(tail.residualCounts))
})

test('两路通道同顺序对齐且各自独立累进', async () => {
  const charge = waveform.channels.find(c => c.id === 'charge').codes
  assert.equal(charge.length, usage.length)
  const u = await slot('1', [13, 39], usage)
  const c = await slot('1', [13, 39], charge)
  assert.notEqual(u.counterEnd, c.counterEnd)
  assert.equal(u.samples, 26)
  assert.equal(c.samples, 26)
})

test('相位分段无缝覆盖窗口，空隙补段', () => {
  const plan = segmentPlanByPhases([10, 55], [
    { id: 'low', range: [10, 25] },
    { id: 'peak', range: [25, 39] },
    { id: 'mid', range: [39, 55] },
  ])
  assert.deepEqual(plan.map(p => p.range), [[10, 25], [25, 39], [39, 55]])
  const withGap = segmentPlanByPhases([6, 38], [
    { id: 'low', range: [6, 16] },
    { id: 'peak', range: [18, 28] },
    { id: 'mid', range: [28, 38] },
  ])
  assert.deepEqual(withGap.map(p => p.range), [[6, 16], [16, 18], [18, 28], [28, 38]])
  assert.deepEqual(segmentPlanByPhases([0, 10], []), [{ id: 'window', range: [0, 10], load: null }])
})

test('ProcessingFrontier：在途样点未确认时拒绝切换，确认后边界正确', () => {
  const f = new ProcessingFrontier(13)
  f.submit(13)
  assert.equal(f.pendingCount, 1)
  assert.throws(() => f.switchBoundary(), /在途样点/)
  f.ack(13)
  assert.equal(f.drained, true)
  assert.equal(f.switchBoundary(), 14) // 切换只对序号 >=14 的样点生效
  f.submit(14); f.submit(15)
  f.ack(14)
  assert.equal(f.ackedThrough, 14) // 15 仍在途，连续前缀停在 14
  assert.throws(() => f.switchBoundary(), /在途样点/)
  f.ack(15)
  assert.equal(f.switchBoundary(), 16)
})

test('档位切换不得把仍在途样点计入新配置：两个槽的序号区间不相交', async () => {
  // 模拟“旧档处理到 seq 20 但最后一点未 ack”的情形：frontier 拒绝开新槽
  const f = new ProcessingFrontier(17)
  for (let i = 17; i < 21; i++) f.submit(i)
  f.ack(17); f.ack(18); f.ack(19) // 20 在途
  assert.throws(() => f.switchBoundary(), /在途/)
})

test('新核溢出槽可用独立标志+回绕计数重建连续数', async () => {
  const overflowContract = {
    ...contract,
    accumulator: { bits: 12, saturating: false, kind: 'overflow' },
    input: { fractionBits: 3, signed: true },
    modes: { 1: { fractionBits: 5, max: 2047, quantum: 0.03125 } },
  }
  const codes = [40, 80, 120, 160, 100, 90, 70, 60, 80, 110]
  const s = await runSlot({
    contract: overflowContract, mode: overflowContract.modes[1], modeId: '1', channelId: 'x',
    codes, range: [0, 10], activationId: 'a', accumulator: new OverflowAccumulator({ bits: 12 }),
  })
  assert.equal(s.overflow, true)
  const rec = reconstructOverflow(s, 12)
  assert.equal(rec.reconstructed, s.continuousCounter)
  assert.equal(rec.method, 'wrap-plus-overflow-count')
  // 对照：饱和核在同样输入下给出 2047 单侧钉死
  const sat = await runSlot({
    contract: { ...overflowContract, accumulator: { bits: 12, saturating: true } },
    mode: { fractionBits: 5, max: 2047, quantum: 0.03125 }, modeId: '1', channelId: 'x',
    codes, range: [0, 10], activationId: 'a2', accumulator: new SaturatingAccumulator({ bits: 12, max: 2047 }),
  })
  assert.equal(sat.counterEnd, 2047)
  assert.equal(sat.saturated, true)
})

test('runSlot 拒绝越界样点序号', async () => {
  await assert.rejects(() => slot('1', [40, 50]), /超出通道/)
})
