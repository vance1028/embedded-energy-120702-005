// 通用小工具：CRC32（板端收据校验）、ID、短哈希、睡眠、深拷贝。
import { createHash } from 'node:crypto'

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

export function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

export function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export function deepClone(value) {
  return JSON.parse(JSON.stringify(value))
}

export function toHexBytes(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join(' ')
}

/** 任意字符串/对象的确定性短哈希（默认 8 字节）。 */
export function shortHash(value, bytes = 8) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return createHash('sha256').update(text).digest().subarray(0, bytes)
}
