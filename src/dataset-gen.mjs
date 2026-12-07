// 合成样本数据集生成器（全部为低压合成数据，无外部输入）：
//  - buildDataWaveform(): 为仓库自带 data/ 班次构造完整 48 点两路波形，
//    主通道前 8 码与 data/initial.bin RAM 中的 u16 种子逐字一致，
//    且关键计数与 shift.json 的独立读数/参考带对齐（生成时自检）。
//  - writeData2Dataset(): 生成 data2/ —— 另一份波形 + 另一份定点配置，
//    专门跨过一次大动态范围窗口（窄档饱和 / 宽档保住峰值 / 低增量没入噪声）。
//  - generateFreshDataset(): 供测试/演示在临时目录再生成一套全新数据，证明项目可办理任意同类申请。

import { mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { runSlot, selectModes } from './core.mjs'
import { timingBand } from './interval.mjs'

// 确定性 PRNG（mulberry32），保证合成波形可复现。
function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const DATA_USAGE = [
  // 0..7：与 data/initial.bin RAM 前 16 字节（8 个小端 u16）逐字一致的早段峰片段
  4, 6, 9, 165, 243, 127, 2, 5,
  // 8..12：峰后回落
  3, 2, 4, 1, 3,
  // 13..16：低负载段 L1，码和 16 -> Q6 量 0.25（对应 shift 事件 ref 窗 [13,17) [0.21,0.28]）
  5, 3, 4, 4,
  // 17..20：低负载段 L2，码和 16 -> 0.25（对应 contract 参考 [17,21) [0.21,0.28]；
  // 班次记录的细档读数 65=0.2539 与本核 64=0.25 相差 1 个 Q8 LSB，属独立现场读数）
  6, 2, 5, 3,
  // 21..38：主负载拱包，18 个码均为 8 的倍数、码和 312；Q6->Q3 精确，
  // 宽档计数恰为 39 -> 39/8=4.875，落在参考 [21,39) [4.7,5.1]（对应 kernel counter=39）
  8, 8, 16, 16, 24, 24, 32, 32, 24, 24, 24, 16, 16, 16, 8, 8, 8, 8,
  // 39..47：尾段；Q6->Q3 舍入计数和恰为 10，故 [21,48) 宽档累计 39+10=49 -> 6.125
  // （对应 shift 事件 at=48 的 format2 counter=49）
  12, 10, 6, 8, 12, 6, 4, 6, 8,
]

const DATA_PHASES = [
  { id: 'early-peak-fragment', range: [0, 8], load: '早段大峰（板载 RAM 种子片段）' },
  { id: 'after-peak', range: [8, 13], load: '峰后回落' },
  { id: 'low-a', range: [13, 17], load: '代表负载：低载 A' },
  { id: 'low-b', range: [17, 21], load: '代表负载：低载 B' },
  { id: 'main-hump', range: [21, 39], load: '代表负载：主拱包' },
  { id: 'tail', range: [39, 48], load: '尾段' },
]

function buildChargeChannel(length, seed, phases) {
  const rnd = mulberry32(seed)
  const codes = []
  for (let i = 0; i < length; i++) {
    const phase = phases.find(p => i >= p.range[0] && i < p.range[1])
    const load = phase?.id ?? 'misc'
    let base = 3
    if (load.includes('peak')) base = 40 + Math.floor(rnd() * 120)
    else if (load.includes('hump')) base = 8 + Math.floor(rnd() * 20)
    else if (load.includes('low')) base = 1 + Math.floor(rnd() * 6)
    else if (load.includes('tail')) base = 2 + Math.floor(rnd() * 8)
    else base = 1 + Math.floor(rnd() * 5)
    codes.push(base)
  }
  return codes
}

export function buildDataWaveform() {
  return {
    schema: 'synthetic-waveform/1',
    description: '教学能效仪班次合成波形（低压）；窗口坐标为样点序号，JSON 中的 [start,end] 按半开区间 [start,end) 解释。',
    coordinate: 'sample-index-half-open',
    unit: 'U（契约档位 quantum 对应的计量单位）',
    channels: [
      { id: 'usage', role: 'billed-usage', signed: true, codes: DATA_USAGE },
      { id: 'charge', role: 'charge', signed: true, codes: buildChargeChannel(DATA_USAGE.length, 20261208, DATA_PHASES) },
    ],
    phases: DATA_PHASES,
  }
}

const DATA2_USAGE = [
  // idle [0,10)
  0, 1, 0, 2, 1, 0, 1, 2, 0, 1,
  // low [10,25)：15 个小码，码和 8 -> Q4 量 0.5（参考 R1 [10,25) [0.30,0.55]）；
  // 宽档 Q2 下 1 码经 ties-even 舍入为 0，低增量没入噪声
  1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1,
  // peak [25,39)：14 个大码，码和 1230；细档 Q6 每码 ×4，在 seq=30 附近把 12 位饱和槽顶到 2047
  70, 80, 90, 100, 110, 120, 110, 100, 90, 80, 70, 60, 70, 80,
  // medium [39,55)：16 个中码，码和 114 -> Q4 量 7.125（参考 R2 [39,55) [5.5,8.5]）
  4, 6, 8, 10, 12, 10, 8, 6, 4, 4, 6, 8, 10, 8, 6, 4,
  // tail [55,64)
  1, 2, 1, 2, 1, 2, 1, 1, 2,
]

const DATA2_PHASES = [
  { id: 'idle', range: [0, 10], load: '待机' },
  { id: 'low', range: [10, 25], load: '代表负载：低载（承诺细分辨率）' },
  { id: 'peak', range: [25, 39], load: '大动态范围窗口：大峰（窄档饱和）' },
  { id: 'medium', range: [39, 55], load: '代表负载：中载' },
  { id: 'tail', range: [55, 64], load: '尾段' },
]

const DATA2_CONTRACT = {
  input: { fractionBits: 4, signed: true },
  accumulator: { bits: 12, saturating: true, kind: 'saturating' },
  modes: {
    1: { name: 'narrow-fine', fractionBits: 6, max: 2047, quantum: 0.015625 },
    2: { name: 'wide-coarse', fractionBits: 2, max: 2047, quantum: 0.25 },
  },
  rounding: 'ties-even',
  intervalUs: [80, 120],
  waveform: { source: 'ram', offset: 0, encoding: 'u16le', count: 64, primaryChannel: 'usage' },
  references: [
    [10, 25, 0.3, 0.55],
    [39, 55, 5.5, 8.5],
  ],
  quality: { coarsePermitted: true, lowerBoundPermitted: true },
}

const DATA2_BOARD = {
  ram: 256,
  flash: 128,
  page: 16,
  regs: { format: 1, scale: 1, counter: 0, saturated: 0, window: 1 },
  clear: ['saturated'],
  sector: 32,
  storageType: 'nor',
  retainRamBytes: 0,
}

const DATA2_SHIFT = {
  events: [
    { at: 30, device: 'kernel', fields: { format: 1, counter: 2047, saturated: 1 } },
    { at: 31, device: 'kernel', fields: { requestedFormat: 2, actualFormat: 1 } },
    { at: 40, device: 'ref', fields: { start: 10, end: 25, range: [0.3, 0.55] } },
    { at: 56, device: 'ref', fields: { start: 39, end: 55, range: [5.5, 8.5] } },
    { at: 57, device: 'kernel', fields: { format: 2, counter: 338 } },
  ],
  requests: [
    { id: 'fine-lower', at: 58, window: [10, 55], minQuantum: 0.02, acceptLower: true },
    { id: 'wide-total', at: 59, window: [10, 55], acceptCoarse: true },
    { id: 'compare', at: 60, window: [10, 55], acceptLower: true },
  ],
}

function u16leBuffer(codes, byteLength) {
  const buf = Buffer.alloc(byteLength ?? codes.length * 2)
  codes.forEach((c, i) => buf.writeUInt16LE(((c % 65536) + 65536) % 65536, i * 2))
  return buf
}

async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

/** 生成 data2/ 全套同结构数据目录（含 initial.bin）。 */
export async function writeData2Dataset(rootDir) {
  const dir = join(rootDir, 'data2')
  await mkdir(dir, { recursive: true })
  const charge = buildChargeChannel(DATA2_USAGE.length, 77123, DATA2_PHASES)
  const waveform = {
    schema: 'synthetic-waveform/1',
    description: '第二套合成波形与定点配置：大动态范围连续记录（低压合成）。',
    coordinate: 'sample-index-half-open',
    unit: 'U',
    channels: [
      { id: 'usage', role: 'billed-usage', signed: true, codes: DATA2_USAGE },
      { id: 'charge', role: 'charge', signed: true, codes: charge },
    ],
    phases: DATA2_PHASES,
  }
  await writeJson(join(dir, 'board.json'), DATA2_BOARD)
  await writeJson(join(dir, 'contract.json'), DATA2_CONTRACT)
  await writeJson(join(dir, 'shift.json'), DATA2_SHIFT)
  await writeJson(join(dir, 'waveform.json'), waveform)
  // initial.bin：RAM 256（前 128B 为 usage 的 64 个 u16，其余 RAM 清零）+ Flash 128 全 FF
  const initial = Buffer.alloc(DATA2_BOARD.ram + DATA2_BOARD.flash, 0xff)
  const ramImage = Buffer.alloc(DATA2_BOARD.ram, 0)
  u16leBuffer(DATA2_USAGE).copy(ramImage, 0)
  ramImage.copy(initial, 0)
  for (let i = DATA2_BOARD.ram; i < initial.length; i++) initial[i] = 0xff
  await writeFile(join(dir, 'initial.bin'), initial)
  await selfCheckData2()
  return { dir, waveform }
}

/** 生成 data/waveform.json（不动 data/ 既有四个文件），并自检锚点。 */
export async function writeDataWaveform(rootDir) {
  const waveform = buildDataWaveform()
  await writeJson(join(rootDir, 'data', 'waveform.json'), waveform)
  await selfCheckData(waveform)
  return waveform
}

async function checkSlot(contract, codes, modeId, range, expect) {
  const modes = selectModes(contract).all
  const slot = await runSlot({
    contract, mode: modes[modeId], modeId, channelId: 'usage', codes, range,
    activationId: 'selfcheck',
  })
  for (const [key, want] of Object.entries(expect)) {
    const got = key === 'counter' ? slot.counterEnd : slot[key]
    if (got !== want) throw new Error(`生成自检失败 mode=${modeId} range=${JSON.stringify(range)} ${key}: got ${got}, want ${want}`)
  }
  return slot
}

async function selfCheckData(waveform) {
  const contract = JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(new URL('../data/contract.json', import.meta.url), 'utf8')))
  const codes = waveform.channels[0].codes
  if (codes.length !== 48) throw new Error('data 波形应为 48 点')
  // 板载 RAM 种子逐字一致
  const seed = [4, 6, 9, 165, 243, 127, 2, 5]
  seed.forEach((c, i) => { if (codes[i] !== c) throw new Error(`RAM 种子前缀 mismatch @${i}`) })
  // 早段峰片段在老核细档下于 seq=5 饱和到 2047
  await checkSlot(contract, codes, '1', [0, 8], { counter: 2047, saturated: true, firstClampSeq: 5 })
  // 低段两个参考窗细档各 64 计数 = 0.25
  await checkSlot(contract, codes, '1', [13, 17], { counter: 64 })
  await checkSlot(contract, codes, '1', [17, 21], { counter: 64 })
  // 主参考窗宽档恰 39 -> 4.875
  await checkSlot(contract, codes, '2', [21, 39], { counter: 39 })
  // [21,48) 宽档 49 -> 6.125
  await checkSlot(contract, codes, '2', [21, 48], { counter: 49 })
  // 申请窗 [13,39) 细档完整不累加饱和：1376
  await checkSlot(contract, codes, '1', [13, 39], { counter: 1376, saturated: false })
  // 申请窗宽档 42
  await checkSlot(contract, codes, '2', [13, 39], { counter: 42 })
  const timing = timingBand(contract.intervalUs, 1)
  if (timing.kLo !== 0.95 || timing.kHi !== 1.05) throw new Error('intervalUs  κ 带异常')
}

async function selfCheckData2() {
  const contract = DATA2_CONTRACT
  const codes = DATA2_USAGE
  if (codes.length !== 64) throw new Error('data2 波形应为 64 点')
  // 低段细档 32 计数 = 0.5；宽档整段低载舍入为 0
  await checkSlot(contract, codes, '1', [10, 25], { counter: 32, saturated: false })
  await checkSlot(contract, codes, '2', [10, 25], { counter: 0 })
  // 峰段细档饱和 2047，首次钳位 seq=30
  await checkSlot(contract, codes, '1', [25, 39], { counter: 2047, saturated: true, firstClampSeq: 30 })
  // 中载段细档 456 = 7.125
  await checkSlot(contract, codes, '1', [39, 55], { counter: 456 })
  // 全窗宽档 338 = 84.5（与 shift 事件 kernel counter=338 对齐）
  await checkSlot(contract, codes, '2', [10, 55], { counter: 338, saturated: false })
  // 全窗细档（单槽）必然饱和——混合策略会按相位拆段
  const wholeFine = await checkSlot(contract, codes, '1', [10, 55], { counter: 2047, saturated: true })
  if (wholeFine.firstClampSeq !== 30) throw new Error('全窗细档首次饱和序号异常')
}

/**
 * 在任意空目录生成一套全新的同类数据（供“另一份波形和配置”的通用性验证）。
 * @param {string} dir 目标数据目录（会创建）
 * @param {object} opts { seed, coreKind:'saturating'|'overflow', fineFrac, wideFrac, intervalUs }
 */
export async function generateFreshDataset(dir, opts = {}) {
  const {
    seed = 424242,
    coreKind = 'saturating',
    fineFrac = 5,
    wideFrac = 1,
    intervalUs = [90, 110],
    rounding = 'ties-even',
  } = opts
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const rnd = mulberry32(seed)
  const n = 40
  const usage = []
  for (let i = 0; i < n; i++) {
    if (i >= 18 && i < 28) usage.push(60 + Math.floor(rnd() * 80)) // 大峰：细档 ×4 必越 12 位有符号限
    else if (i >= 6 && i < 16) usage.push(1 + Math.floor(rnd() * 5)) // 低载
    else usage.push(2 + Math.floor(rnd() * 8))
  }
  const phases = [
    { id: 'low', range: [6, 16], load: '低载' },
    { id: 'peak', range: [18, 28], load: '大峰' },
    { id: 'mid', range: [28, 38], load: '中载' },
  ]
  const contract = {
    input: { fractionBits: 3, signed: true },
    accumulator: { bits: 12, saturating: coreKind === 'saturating', kind: coreKind },
    modes: {
      1: { fractionBits: fineFrac, max: 2047, quantum: 2 ** -fineFrac },
      2: { fractionBits: wideFrac, max: 2047, quantum: 2 ** -wideFrac },
    },
    rounding,
    intervalUs,
    references: [[6, 16, 0.2, 0.9], [28, 38, 2, 60]],
    quality: { coarsePermitted: true, lowerBoundPermitted: true },
  }
  const board = {
    ram: 128, flash: 64, page: 16,
    regs: { format: 1, scale: 1, counter: 0, saturated: 0, ...(coreKind === 'overflow' ? { overflow: 0, overflowCount: 0 } : {}), window: 1 },
    clear: coreKind === 'overflow' ? ['saturated', 'overflow'] : ['saturated'],
    sector: 32, storageType: 'nor', retainRamBytes: 0,
  }
  const shift = {
    events: [],
    requests: [
      { id: 'fresh-lower', at: 40, window: [6, 38], minQuantum: 2 ** -fineFrac, acceptLower: true },
      { id: 'fresh-coarse', at: 41, window: [6, 38], acceptCoarse: true },
    ],
  }
  const waveform = {
    schema: 'synthetic-waveform/1',
    coordinate: 'sample-index-half-open',
    channels: [{ id: 'usage', role: 'billed-usage', signed: true, codes: usage }],
    phases,
  }
  await writeJson(join(dir, 'board.json'), board)
  await writeJson(join(dir, 'contract.json'), contract)
  await writeJson(join(dir, 'shift.json'), shift)
  await writeJson(join(dir, 'waveform.json'), waveform)
  const initial = Buffer.alloc(board.ram + board.flash, 0xff)
  u16leBuffer(usage, board.ram).copy(initial, 0)
  for (let i = board.ram; i < initial.length; i++) initial[i] = 0xff
  await writeFile(join(dir, 'initial.bin'), initial)
  return { dir, contract, waveform }
}
