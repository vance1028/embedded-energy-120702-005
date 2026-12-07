// 数据目录加载：每个“同目录结构”的合成板数据目录包含
//   board.json     板卡存储布局与寄存器（bench/board.mjs 使用）
//   initial.bin    RAM + 非易失区初始镜像
//   contract.json 采样符号/Q 格式/舍入/间距/档位/参考见证/降级许可
//   shift.json     班次独立观测事件与测量申请（不随台架自动回放）
//   waveform.json  可选：完整合成采样波形（两路通道 + 代表性负载相位）
import { readFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { assertRounding } from './fixedpoint.mjs'

async function readJsonIfExists(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export function validateContract(contract) {
  const errors = []
  if (!contract || typeof contract !== 'object') throw new Error('contract.json 不是对象')
  const input = contract.input
  if (!input || !Number.isInteger(input.fractionBits) || input.fractionBits < 0) {
    errors.push('input.fractionBits 必须是非负整数')
  }
  if (typeof input?.signed !== 'boolean') errors.push('input.signed 必须是布尔值')
  const acc = contract.accumulator
  if (!acc || !Number.isInteger(acc.bits) || acc.bits < 1 || acc.bits > 32) {
    errors.push('accumulator.bits 必须是 1..32 的整数')
  }
  if (typeof acc?.saturating !== 'boolean') errors.push('accumulator.saturating 必须是布尔值')
  assertRounding(contract.rounding) // 抛出即非法
  const iv = contract.intervalUs
  if (!Array.isArray(iv) || iv.length !== 2 || !(iv[0] > 0) || !(iv[1] >= iv[0])) {
    errors.push('intervalUs 必须是正的 [minUs,maxUs]')
  }
  const modes = contract.modes
  if (!modes || typeof modes !== 'object' || Object.keys(modes).length === 0) {
    errors.push('modes 至少包含一个档位')
  } else {
    for (const [id, mode] of Object.entries(modes)) {
      if (!Number.isInteger(mode.fractionBits) || mode.fractionBits < 0) errors.push(`modes.${id}.fractionBits 非法`)
      if (!Number.isInteger(mode.max) || mode.max <= 0) errors.push(`modes.${id}.max 必须是正整数`)
      const expectedQuantum = 2 ** -mode.fractionBits
      if (mode.quantum !== undefined && Math.abs(mode.quantum - expectedQuantum) > 1e-12) {
        errors.push(`modes.${id}.quantum 应为 ${expectedQuantum}（=2^-fractionBits）`)
      }
    }
  }
  if (!Array.isArray(contract.references)) errors.push('references 必须是数组')
  else {
    contract.references.forEach((r, i) => {
      if (!Array.isArray(r) || r.length !== 4 || r.some((v, j) => j < 2 ? !Number.isInteger(v) : !(Number.isFinite(v)))) {
        errors.push(`references[${i}] 必须是 [start,end,lo,hi]`)
      } else if (r[2] > r[3]) errors.push(`references[${i}] 上下界倒置`)
    })
  }
  if (errors.length) throw new Error('契约校验失败:\n  - ' + errors.join('\n  - '))
  return contract
}

export async function loadDataset(dataDir) {
  const [boardSpec, contract, shift, waveform, initialBin] = await Promise.all([
    readJsonIfExists(join(dataDir, 'board.json')),
    readJsonIfExists(join(dataDir, 'contract.json')),
    readJsonIfExists(join(dataDir, 'shift.json')),
    readJsonIfExists(join(dataDir, 'waveform.json')),
    readFile(join(dataDir, 'initial.bin')),
  ])
  if (!boardSpec) throw new Error(`缺少 ${dataDir}/board.json`)
  if (!contract) throw new Error(`缺少 ${dataDir}/contract.json`)
  validateContract(contract)
  if (initialBin.length !== boardSpec.ram + boardSpec.flash) {
    throw new Error(`initial.bin 长度 ${initialBin.length} 与 ram+flash=${boardSpec.ram + boardSpec.flash} 不一致`)
  }
  const requests = shift?.requests ?? []
  const events = shift?.events ?? []
  for (const req of requests) {
    if (!req.id || !Array.isArray(req.window) || req.window.length !== 2) {
      throw new Error(`shift.json 请求非法: ${JSON.stringify(req)}`)
    }
  }
  if (waveform) validateWaveform(waveform, contract)
  return { dataDir, boardSpec, contract, shift: shift ?? { events: [], requests: [] }, waveform, initialBin }
}

export function validateWaveform(waveform, contract) {
  if (!waveform || !Array.isArray(waveform.channels) || waveform.channels.length === 0) {
    throw new Error('waveform.json 必须包含非空 channels 数组')
  }
  const lengths = new Set()
  for (const ch of waveform.channels) {
    if (!ch.id || !Array.isArray(ch.codes) || ch.codes.length === 0) {
      throw new Error('waveform 通道必须有 id 与非空 codes')
    }
    if (!ch.codes.every(Number.isSafeInteger)) throw new Error(`通道 ${ch.id} 的样点必须是安全整数码`)
    lengths.add(ch.codes.length)
  }
  if (lengths.size > 1) throw new Error('同一波形的各通道样点数必须一致（同来件顺序对齐）')
  // 输入 Q 位宽若给了 width，则码应能放进该位模式（有符号解释由核心处理）
  const width = contract.input.width
  if (width) {
    const limit = 2 ** width
    for (const ch of waveform.channels) {
      for (const c of ch.codes) {
        if (c < -(2 ** (width - 1)) || c > limit - 1) {
          throw new Error(`通道 ${ch.id} 样点 ${c} 超出输入 ${width} 位范围`)
        }
      }
    }
  }
  return waveform
}

/** shift.json 中 device==='ref' 的独立积分见证，归一化为 {start,end,range,source,at}。 */
export function extractShiftReferences(shift) {
  const out = []
  for (const ev of shift?.events ?? []) {
    if (ev.device === 'ref' && ev.fields?.range && Number.isInteger(ev.fields.start) && Number.isInteger(ev.fields.end)) {
      out.push({
        start: ev.fields.start,
        end: ev.fields.end,
        lo: ev.fields.range[0],
        hi: ev.fields.range[1],
        at: ev.at,
        source: 'shift-event',
        eventDevice: ev.device,
      })
    }
  }
  for (const [start, end, lo, hi] of (shift ? [] : [])) { /* noop */ }
  return out
}

/** 合并契约参考表与班次独立见证，带来源标记。 */
export function allReferences(dataset) {
  const refs = (dataset.contract.references ?? []).map(([start, end, lo, hi]) => ({
    start, end, lo, hi, source: 'contract',
  }))
  refs.push(...extractShiftReferences(dataset.shift))
  return refs
}
