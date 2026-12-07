// 定点数原语：Q 格式解码、按契约舍入、位宽累加器（老核饱和 / 新核溢出标志）。
// 全部使用整数或精确有理数，避免浮点在舍入边界上的歧义。

export const ROUNDING_MODES = Object.freeze(['ties-even', 'ties-away', 'trunc'])

export function assertRounding(mode) {
  if (!ROUNDING_MODES.includes(mode)) {
    throw new Error(`不支持的舍入契约: ${String(mode)}（可选 ${ROUNDING_MODES.join(' / ')}）`)
  }
}

/**
 * 有理数 num/den（den > 0）按契约舍入到整数。
 * - ties-even：恰在半整数时取偶数（银行家舍入，contract.json 的默认契约）
 * - ties-away：恰在半整数时远离零
 * - trunc：向零截断
 */
export function roundRational(num, den, rounding = 'ties-even') {
  assertRounding(rounding)
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || den <= 0) {
    throw new Error(`roundRational 参数非法: num=${num}, den=${den}`)
  }
  const sign = num < 0 ? -1 : 1
  const a = Math.abs(num)
  const q = Math.floor(a / den)
  const r = a - q * den
  const twice = r * 2
  let roundedAbs = q
  if (twice > den) {
    roundedAbs = q + 1
  } else if (twice === den) {
    if (rounding === 'trunc') roundedAbs = q
    else if (rounding === 'ties-away') roundedAbs = q + 1
    else roundedAbs = q % 2 === 0 ? q : q + 1 // ties-even
  } else if (rounding === 'trunc') {
    roundedAbs = q
  } else {
    roundedAbs = q
  }
  return roundedAbs === 0 ? 0 : sign * roundedAbs // 归一化 -0
}

/**
 * 把输入 Q(fromFrac) 的整数码转换为目标 Q(toFrac) 的整数计数。
 * 位宽增大时是精确移位；位宽减小时按配置契约舍入。
 */
export function convertQ(code, fromFrac, toFrac, rounding = 'ties-even') {
  if (!Number.isSafeInteger(code)) throw new Error(`Q 码必须是安全整数: ${code}`)
  if (!Number.isInteger(fromFrac) || !Number.isInteger(toFrac) || fromFrac < 0 || toFrac < 0) {
    throw new Error('Q 小数位必须是非负整数')
  }
  if (toFrac >= fromFrac) return code * 2 ** (toFrac - fromFrac)
  return roundRational(code, 2 ** (fromFrac - toFrac), rounding)
}

/** 把 Q(frac) 整数计数解释为物理量（Number 浮点仅用于展示/区间端点，区间运算保留精确界）。 */
export function qToPhysical(count, frac) {
  return count / 2 ** frac
}

/** 有符号位模式解码：width 位二补码 -> 整数。 */
export function decodeTwoComplement(code, width) {
  if (!Number.isInteger(code) || code < 0 || code > 2 ** width - 1) {
    throw new Error(`位模式超出 ${width} 位: ${code}`)
  }
  return code >= 2 ** (width - 1) ? code - 2 ** width : code
}

/** 小端 u16 读取。 */
export function readU16LE(buffer, offset) {
  return buffer[offset] | (buffer[offset + 1] << 8)
}

/**
 * 老核累加器：固定位宽、有符号、溢出即饱和到 ±极值，并置饱和锁存。
 * 与 data/board.json 的 saturated 读后清零锁存对应。
 */
export class SaturatingAccumulator {
  constructor({ bits = 12, signed = true, max = null } = {}) {
    this.bits = bits
    this.signed = signed
    this.max = max ?? (signed ? 2 ** (bits - 1) - 1 : 2 ** bits - 1)
    this.min = signed ? -(2 ** (bits - 1)) : 0
    this.value = 0
    this.saturated = false
    this.clampCount = 0
    this.firstSaturationSeq = null
    this.preClampValue = null
  }

  /** 加入一个已转换的整数增量；seq 为样点序号，用于把饱和边界钉在真实来件序上。 */
  add(increment, seq = null) {
    const before = this.value
    const raw = before + increment
    if (raw > this.max) {
      if (!this.saturated) {
        this.firstSaturationSeq = seq
        this.preClampValue = raw
      }
      this.saturated = true
      this.clampCount += 1
      this.value = this.max
      return { value: this.value, clamped: true, direction: 'high', raw, seq }
    }
    if (raw < this.min) {
      if (!this.saturated) {
        this.firstSaturationSeq = seq
        this.preClampValue = raw
      }
      this.saturated = true
      this.clampCount += 1
      this.value = this.min
      return { value: this.value, clamped: true, direction: 'low', raw, seq }
    }
    this.value = raw
    return { value: this.value, clamped: false, direction: null, raw, seq }
  }

  /** 对应真实读回边界：读取当前值与锁存（板端 saturated 寄存器读后清零）。 */
  readBoundary() {
    return { counter: this.value, saturated: this.saturated }
  }

  /** 读回后清锁存（模拟 clear 列表寄存器的读后清零）；不清累加值。 */
  clearLatch() {
    this.saturated = false
  }

  arm(value = 0) {
    if (value < this.min || value > this.max) throw new Error('arm 值超出累加器范围')
    this.value = value
    this.saturated = false
    this.clampCount = 0
    this.firstSaturationSeq = null
    this.preClampValue = null
  }
}

/**
 * 新核累加器：同样位宽，但溢出不饱和——寄存器按 2^bits 回绕，另有独立粘滞溢出标志。
 * 模型账本保留连续整数和；overflowCount 记录模回绕次数（镜像到板端同名寄存器），
 * 真实读回边界用 {overflow 标志, overflowCount, counter 位模式} 重建连续数。
 */
export class OverflowAccumulator {
  constructor({ bits = 12, signed = true } = {}) {
    this.bits = bits
    this.signed = signed
    this.modulus = 2 ** bits
    this.mask = this.modulus - 1
    this.value = 0 // 寄存器当前无符号位模式
    this.overflow = false // 独立粘滞溢出标志（累计值越出有符号范围即置位）
    this.overflowCount = 0 // 模 2^bits 回绕次数（重建用）
    this.firstOverflowSeq = null
    this.continuous = 0 // 模型侧连续整数和（= 已处理增量之和）
  }

  get signedValue() {
    return this.signed && this.value >= 2 ** (this.bits - 1) ? this.value - this.modulus : this.value
  }

  add(increment, seq = null) {
    this.continuous += increment
    this.value = ((this.continuous % this.modulus) + this.modulus) % this.modulus
    this.overflowCount = Math.trunc(this.continuous / this.modulus)
    const limit = this.signed ? 2 ** (this.bits - 1) - 1 : this.modulus - 1
    const min = this.signed ? -(2 ** (this.bits - 1)) : 0
    const crossed = this.continuous > limit || this.continuous < min
    if (crossed) {
      if (!this.overflow) this.firstOverflowSeq = seq
      this.overflow = true
    }
    return { value: this.value, registerBits: this.value, signedValue: this.signedValue, overflow: crossed, seq }
  }

  readBoundary() {
    return {
      counter: this.value,
      counterSigned: this.signedValue,
      counterBits: this.value,
      overflow: this.overflow,
      overflowCount: this.overflowCount,
    }
  }

  clearLatch() {
    this.overflow = false
  }

  arm(value = 0) {
    this.value = ((value % this.modulus) + this.modulus) % this.modulus
    this.continuous = value
    this.overflow = false
    this.overflowCount = Math.trunc(value / this.modulus)
    this.firstOverflowSeq = null
  }
}

/** 按契约构造累加器。 */
export function createAccumulator(accumulatorSpec = {}, modeSpec = {}) {
  const bits = accumulatorSpec.bits ?? 12
  const signed = accumulatorSpec.signed ?? true
  if (accumulatorSpec.kind === 'overflow' || (!accumulatorSpec.saturating && accumulatorSpec.kind !== 'saturating')) {
    return new OverflowAccumulator({ bits, signed })
  }
  return new SaturatingAccumulator({ bits, signed, max: modeSpec.max ?? accumulatorSpec.max ?? null })
}
