import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  roundRational, convertQ, decodeTwoComplement, readU16LE,
  SaturatingAccumulator, OverflowAccumulator, createAccumulator,
} from '../src/fixedpoint.mjs'

test('roundRational 三种契约在半整数边界行为正确', () => {
  assert.equal(roundRational(127, 2, 'ties-even'), 64) // 63.5 -> 偶 64
  assert.equal(roundRational(129, 2, 'ties-even'), 64) // 64.5 -> 偶 64
  assert.equal(roundRational(129, 2, 'ties-away'), 65)
  assert.equal(roundRational(-127, 2, 'ties-away'), -64)
  assert.equal(roundRational(127, 2, 'trunc'), 63)
  assert.equal(roundRational(-127, 2, 'trunc'), -63)
  assert.equal(roundRational(3, 8, 'ties-even'), 0)   // 0.375
  assert.equal(roundRational(4, 8, 'ties-even'), 0)   // 0.5 -> 0（偶数）
  assert.equal(roundRational(12, 8, 'ties-even'), 2) // 1.5 -> 2（偶数）
  assert.throws(() => roundRational(1, 2, 'bogus'), /舍入契约/)
})

test('convertQ 升位精确移位、降位按契约舍入（data 契约 Q6->Q8/Q3）', () => {
  assert.equal(convertQ(243, 6, 8, 'ties-even'), 972) // ×4 精确
  assert.equal(convertQ(165, 6, 8, 'ties-even'), 660)
  assert.equal(convertQ(243, 6, 3, 'ties-even'), 30)  // 30.375 -> 30
  assert.equal(convertQ(127, 6, 3, 'ties-even'), 16)  // 15.875 -> 16
  assert.equal(convertQ(4, 6, 3, 'ties-even'), 0)     // 0.5  ties-even -> 0
  assert.equal(convertQ(12, 6, 3, 'trunc'), 1)       // 1.5 截断 -> 1
  assert.equal(convertQ(-1, 4, 2, 'ties-even'), 0)    // -0.25 -> 0
  assert.equal(convertQ(-6, 4, 2, 'ties-even'), -2)   // -1.5 -> -2（偶）
})

test('二补码与小端 u16 解码', () => {
  assert.equal(decodeTwoComplement(0xff0, 12), -16)  // 12 位 -16 的位模式
  assert.equal(decodeTwoComplement(0x800, 12), -2048)
  assert.equal(decodeTwoComplement(0x7ff, 12), 2047)
  const buf = Buffer.from([0xa5, 0x00, 0xf3, 0x00])
  assert.equal(readU16LE(buf, 0), 165)
  assert.equal(readU16LE(buf, 2), 243)
})

test('老核 12 位饱和累加器：钉在 2047 并置锁存，首次钳位序号可追', () => {
  const acc = new SaturatingAccumulator({ bits: 12, signed: true, max: 2047 })
  const seq = [4, 6, 9, 165, 243, 127].map((c, i) => ({ c, n: c * 4, i }))
  let clampedAt = null
  for (const { n, i } of seq) {
    const r = acc.add(n, i)
    if (r.clamped && clampedAt === null) clampedAt = i
  }
  assert.equal(acc.value, 2047)
  assert.equal(acc.saturated, true)
  assert.equal(clampedAt, 5) // 127*4=508 使累计 2216 越界
  assert.equal(acc.preClampValue, 2216)
  const b = acc.readBoundary()
  assert.deepEqual(b, { counter: 2047, saturated: true })
  acc.clearLatch()
  assert.equal(acc.saturated, false)
  acc.arm(0)
  assert.equal(acc.value, 0)
  assert.equal(acc.saturated, false)
})

test('新核溢出累加器：回绕 + 独立标志 + 回绕计数可重建连续数', () => {
  const acc = new OverflowAccumulator({ bits: 12, signed: true })
  // 累计到 2216（超过有符号正限 2047）：寄存器位模式 2216，连续和 2216
  for (const n of [16, 24, 36, 660, 972, 508]) acc.add(n, null)
  assert.equal(acc.continuous, 2216)
  assert.equal(acc.value, 2216) // 未到模 4096，位模式即原值（有符号视图为负）
  assert.equal(acc.signedValue, 2216 - 4096)
  assert.equal(acc.overflow, true)
  assert.equal(acc.overflowCount, 0) // 模回绕次数（重建公式用）
  // 再加到超过 4096：发生一次模回绕
  acc.add(2000, 6)
  assert.equal(acc.continuous, 4216)
  assert.equal(acc.value, 120)
  assert.equal(acc.overflowCount, 1)
  const rec = acc.overflowCount * 4096 + acc.value
  assert.equal(rec, acc.continuous)
})

test('createAccumulator 按契约 kind/saturating 选择核代际', () => {
  assert.ok(createAccumulator({ bits: 12, saturating: true }, { max: 2047 }) instanceof SaturatingAccumulator)
  assert.ok(createAccumulator({ bits: 12, saturating: false, kind: 'overflow' }) instanceof OverflowAccumulator)
  assert.ok(createAccumulator({ bits: 12, saturating: false }) instanceof OverflowAccumulator)
})
