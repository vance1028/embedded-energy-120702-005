// 计量核 ↔ 模拟板的联调层：
//  - 档位使能必须真实 reg-write + reg-read 回读一致才记录为 effective（防止 shift.json 中
//    requestedFormat=2 / actualFormat=1 那种“申请了但板端未生效”被误当已切换）；
//  - 每个积分槽在真实读回边界读取 counter 与读后清零的 saturated/overflow 锁存并与核账本对账；
//  - 合成波形主通道可经 RAM write/read 真实过一遍板卡；
//  - 报告收据按 NOR 页约束写入 Flash 末扇区并读回校验。

import { crc32, shortHash } from './util.mjs'

export class BoardLink {
  /**
   * @param {import('./board-client.mjs').BoardClient} client
   * @param {object} boardSpec data/board.json
   */
  constructor(client, boardSpec) {
    this.client = client
    this.spec = boardSpec
    this.trace = []
  }

  log(step) {
    const entry = { at: new Date().toISOString(), boot: this.client.boot, tick: this.client.tick, ...step }
    this.trace.push(entry)
    return entry
  }

  async inspect() {
    const info = await this.client.inspect()
    this.log({ op: 'inspect', ram: info.ram, flash: info.flash, wear: info.wear })
    return info
  }

  hasRegister(name) {
    return Object.hasOwn(this.spec.regs ?? {}, name)
  }

  /**
   * 真实使能某档位：写 format 寄存器（必要时写 scale），再读回实际值。
   * 只有回读等于请求值才返回 verified=true 的使能证据。
   */
  async enableMode({ modeId, mode, activationId, note = '' }) {
    const wanted = Number(modeId)
    if (!Number.isInteger(wanted)) throw new Error(`档位 id 必须可映射为整数寄存器值: ${modeId}`)
    const writeReply = await this.client.regWrite('format', wanted)
    const readReply = await this.client.regRead('format')
    const actual = readReply.value
    const verified = actual === wanted
    const evidence = {
      activationId,
      kind: 'mode-enable',
      modeId: String(modeId),
      fractionBits: mode.fractionBits,
      quantum: mode.quantum ?? 2 ** -mode.fractionBits,
      register: 'format',
      requested: wanted,
      writeAck: writeReply.value,
      actualReadback: actual,
      readbackBoot: readReply.boot,
      readbackTick: readReply.tick,
      verified,
      effective: verified,
      note,
      at: new Date().toISOString(),
    }
    this.log({ op: 'enableMode', ...evidence })
    if (!verified) {
      throw new Error(`档位 ${modeId} 板端使能未生效：请求 ${wanted}，回读 ${actual}`)
    }
    return evidence
  }

  /**
   * 仅登记切换申请而不写板（复现 shift 事件 at=27 的 requested/actual 分叉）。
   * 返回的证据 effective=false，接收端不得据此放行降级。
   */
  recordSwitchRequest({ modeId, reason = '' }) {
    const evidence = {
      kind: 'mode-switch-request',
      modeId: String(modeId),
      requested: Number(modeId),
      actualReadback: this.spec.regs?.format ?? null,
      verified: false,
      effective: false,
      reason,
      at: new Date().toISOString(),
    }
    this.log({ op: 'switch-request-only', ...evidence })
    return evidence
  }

  /** 武装一个新累计槽：写 counter=0（并可选推进 window），回读确认。 */
  async armSlot({ slotId, windowSeq = null }) {
    const w = await this.client.regWrite('counter', 0)
    const r = await this.client.regRead('counter')
    const armed = r.value === 0
    let windowValue = null
    if (this.hasRegister('window') && windowSeq !== null) {
      // window 寄存器在本实验中作为窗口/槽号；写入坐标序号便于板端留痕
      const wr = await this.client.regWrite('window', windowSeq)
      windowValue = wr.value
    }
    const evidence = { slotId, armed, counterWriteAck: w.value, counterReadback: r.value, windowValue, boot: r.boot, tick: r.tick }
    this.log({ op: 'armSlot', ...evidence })
    return evidence
  }

  /** 逐样点把核累加值镜像到板端 counter 寄存器（写应答即板端确认）。 */
  async mirrorCounter(value, seq) {
    const reply = await this.client.regWrite('counter', Math.trunc(value))
    return { seq, value: reply.value, boot: reply.boot, tick: reply.tick }
  }

  /**
   * 真实读回边界：读 counter，再读锁存寄存器（board.json clear 中列出的寄存器读后清零）。
   * 必须在槽处理结束、所有样点镜像完成后调用。
   */
  async readBoundary({ slotId }) {
    const counterReply = await this.client.regRead('counter')
    const boundary = {
      slotId,
      counter: counterReply.value,
      boot: counterReply.boot,
      tick: counterReply.tick,
      latches: {},
      at: new Date().toISOString(),
    }
    if (this.hasRegister('saturated')) {
      const r = await this.client.regRead('saturated') // 读后清零
      boundary.latches.saturated = r.value
      boundary.saturated = r.value === 1
    }
    if (this.hasRegister('overflow')) {
      const r = await this.client.regRead('overflow') // 读后清零
      boundary.latches.overflow = r.value
      boundary.overflow = r.value === 1
    }
    if (this.hasRegister('overflowCount')) {
      const r = await this.client.regRead('overflowCount')
      boundary.overflowCount = r.value
    }
    this.log({ op: 'readBoundary', ...boundary })
    return boundary
  }

  /** 读 RAM 一段字节。 */
  async readRam(offset, count) {
    const r = await this.client.readArea('ram', offset, count)
    return Buffer.from(r.bytes)
  }

  /** 把 u16 码流写入板端 RAM 并读回解码，返回读回的码数组（板卡中介的权威样点）。 */
  async stageU16Channel(codes, { offset = 0 } = {}) {
    const bytes = Buffer.alloc(codes.length * 2)
    codes.forEach((code, i) => {
      let c = code
      if (c < 0) c += 2 ** 16
      if (!Number.isInteger(c) || c < 0 || c > 0xffff) throw new Error(`u16 样点越界: ${code}`)
      bytes.writeUInt16LE(c, i * 2)
    })
    if (offset + bytes.length > this.spec.ram) {
      throw new Error(`波形缓冲 ${bytes.length}B 超出 RAM ${this.spec.ram}B（offset=${offset}）`)
    }
    const written = await this.client.writeArea('ram', offset, [...bytes])
    const readback = await this.readRam(offset, bytes.length)
    const decoded = []
    for (let i = 0; i < codes.length; i++) decoded.push(readback.readUInt16LE(i * 2))
    const match = decoded.every((c, i) => c === (codes[i] < 0 ? codes[i] + 2 ** 16 : codes[i]))
    const evidence = {
      op: 'stageU16Channel', offset, bytes: bytes.length, written: written.written,
      readbackSha: shortHash(readback, 16).toString('hex'), match, boot: written.boot, tick: written.tick,
    }
    this.log(evidence)
    if (!match) throw new Error('波形写入 RAM 后读回不一致')
    return { codes: decoded, evidence }
  }

  /**
   * 写 32 字节报告收据到 Flash 末扇区（先擦除；按 page 切分写，遵守 NOR 页不得跨页），读回校验。
   */
  async persistReceipt(receipt) {
    const sector = this.spec.sector ?? this.spec.page * 2
    const offset = this.spec.flash - sector
    if (offset % sector !== 0) throw new Error('收据扇区地址未对齐')
    if (receipt.length > sector) throw new Error(`收据 ${receipt.length}B 超过扇区 ${sector}B`)
    const erased = await this.client.erase(offset)
    // 按页边界切分写入
    const page = this.spec.page
    let pos = 0
    const chunks = []
    while (pos < receipt.length) {
      const pageStart = Math.floor((offset + pos) / page) * page
      const pageEnd = pageStart + page
      const chunkEndAbs = Math.min(offset + receipt.length, pageEnd)
      const chunkLen = chunkEndAbs - (offset + pos)
      const chunk = [...receipt.subarray(pos, pos + chunkLen)]
      const w = await this.client.writeArea('flash', offset + pos, chunk)
      chunks.push({ offset: offset + pos, bytes: chunkLen, written: w.written })
      pos += chunkLen
    }
    const readbackReply = await this.client.readArea('flash', offset, receipt.length)
    const readback = Buffer.from(readbackReply.bytes)
    const verified = readback.equals(receipt)
    const inspect = await this.inspect()
    const result = {
      area: 'flash', offset, sector, page, chunks,
      receiptHex: receipt.toString('hex'),
      readbackHex: readback.toString('hex'),
      verified,
      erasedBytes: erased.erased,
      wear: inspect.wear,
      boot: this.client.boot, tick: this.client.tick,
    }
    this.log({ op: 'persistReceipt', offset, verified })
    if (!verified) throw new Error('Flash 收据读回校验失败')
    return result
  }

  async advance(delta) {
    const r = await this.client.advance(delta)
    return { tick: r.tick, boot: r.boot }
  }

  close() { this.client.close() }
}

/** 构造 32 字节固定布局报告收据（布局见 docs/CORE.md）。 */
export function buildReceipt({ reportId, configId, statusCode, totalLo, totalHi }) {
  const buf = Buffer.alloc(32)
  buf.writeUInt8(0x4d, 0) // 'M'
  buf.writeUInt8(0x52, 1) // 'R'
  buf.writeUInt8(1, 2) // version
  buf.writeUInt8(statusCode, 3)
  const cfgHex = configId.replace(/^cfg_/, '')
  if (!/^[0-9a-f]{16}$/.test(cfgHex)) throw new Error(`configId 非预期: ${configId}`)
  Buffer.from(cfgHex, 'hex').copy(buf, 4)
  const scale = 1e6
  const encode = v => (v === null || v === undefined || !Number.isFinite(v)) ? 0xffffffff : Math.round(v * scale) >>> 0
  buf.writeUInt32LE(encode(totalLo), 12)
  buf.writeUInt32LE(encode(totalHi), 16)
  shortHash(reportId, 8).copy(buf, 20)
  buf.writeUInt32LE(crc32(buf.subarray(0, 28)), 28)
  return buf
}

export const STATUS_CODE = { rejected: 0, accepted: 1, 'accepted-degraded': 2, 'accepted-with-warnings': 3 }
