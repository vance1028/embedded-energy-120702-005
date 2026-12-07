import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnBoard } from '../src/board-client.mjs'
import { BoardLink, buildReceipt } from '../src/board-link.mjs'
import { readFile } from 'node:fs/promises'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const boardSpec = JSON.parse(await readFile(join(root, 'data', 'board.json'), 'utf8'))

test('BoardLink：真实使能回读、RAM 波形过板、Flash 收据页写读回', { timeout: 20000 }, async () => {
  const board = await spawnBoard({ dataDir: join(root, 'data') })
  try {
    const link = new BoardLink(board.client, boardSpec)
    const inspect = await link.inspect()
    assert.equal(inspect.ram, 96)
    assert.equal(inspect.flash, 64)

    // 真实切换到宽档：write format=2 后 readback 必须为 2
    const ev = await link.enableMode({ modeId: '2', mode: { fractionBits: 3, quantum: 0.125 }, activationId: 'act-test-2' })
    assert.equal(ev.verified, true)
    assert.equal(ev.effective, true)
    assert.equal(ev.actualReadback, 2)
    assert.equal((await board.client.regRead('format')).value, 2)

    // 主通道 8 个种子码经 RAM 写入并读回一致
    const codes = [4, 6, 9, 165, 243, 127, 2, 5]
    const staged = await link.stageU16Channel(codes, { offset: 0 })
    assert.equal(staged.evidence.match, true)
    assert.deepEqual(staged.codes.slice(0, 8), codes)

    // 32 字节收据写入末扇区（offset=32，跨两个 16B 页，链路自动切分）并读回一致
    const receipt = buildReceipt({ reportId: 'rpt_test_0001', configId: 'cfg_0123456789abcdef', statusCode: 2, totalLo: 5.25, totalHi: 9.9 })
    assert.equal(receipt.length, 32)
    const persisted = await link.persistReceipt(receipt)
    assert.equal(persisted.verified, true)
    assert.equal(persisted.offset, 32)
    const raw = await board.client.readArea('flash', 32, 32)
    assert.deepEqual([...raw.bytes], [...receipt])
    // 收据头魔数与状态码
    assert.equal(raw.bytes[0], 0x4d)
    assert.equal(raw.bytes[1], 0x52)
    assert.equal(raw.bytes[3], 2)
  } finally {
    await board.close()
  }
})

test('BoardLink：板端回读与请求不一致时使能证据无效并抛错（at=27 陷阱闸门）', async () => {
  const fakeClient = {
    boot: 1, tick: 0,
    async regWrite() { return { value: 2, boot: 1, tick: 0 } },
    async regRead(name) {
      // 模拟“申请 format=2 但实际仍为 1”的未生效板端
      return { value: name === 'format' ? 1 : 0, boot: 1, tick: 0 }
    },
  }
  const link = new BoardLink(fakeClient, boardSpec)
  await assert.rejects(
    () => link.enableMode({ modeId: '2', mode: { fractionBits: 3 }, activationId: 'act-fake' }),
    /未生效/,
  )
  const pending = link.recordSwitchRequest({ modeId: '2', reason: 'shift at=27' })
  assert.equal(pending.effective, false)
  assert.equal(pending.verified, false)
})

test('板卡进程可使用独立数据目录启动（data2 同构目录）', { timeout: 20000 }, async () => {
  const board = await spawnBoard({ dataDir: join(root, 'data2') })
  try {
    const link = new BoardLink(board.client, JSON.parse(await readFile(join(root, 'data2', 'board.json'), 'utf8')))
    const info = await link.inspect()
    assert.equal(info.ram, 256)
    assert.equal(info.flash, 128)
    const ram = await link.readRam(0, 128)
    assert.equal(ram.readUInt16LE(0), 0)        // data2 usage[0]=0（idle）
    assert.equal(ram.readUInt16LE(24 * 2), 1)   // low 段最后一个码（index 24）
    assert.equal(ram.readUInt16LE(30 * 2), 120) // 峰段最大码（index 30）
  } finally {
    await board.close()
  }
})
