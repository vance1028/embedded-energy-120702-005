// 模拟板 TCP 回环客户端 + 子进程启动器。
// 协议见 接口.md：换行分隔 UTF-8 JSON，请求 {id, op, ...}，响应 {id, boot, tick, ok, ...}。
// 客户端按 id 关联响应，readline 缓冲天然处理粘包/分片（台架测试曾故意 split write）。

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { connect } from 'node:net'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const BENCH_BOARD = join(dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'board.mjs')

export class BoardError extends Error {
  constructor(message, { op, error, reply } = {}) {
    super(message)
    this.name = 'BoardError'
    this.op = op
    this.boardError = error
    this.reply = reply
  }
}

export class BoardClient {
  constructor(socket, { onClose } = {}) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.boot = null
    this.tick = 0
    this.closed = false
    this.onClose = onClose
    this.lines = createInterface({ input: socket, crlfDelay: Infinity })
    this.lines.on('line', line => this.#onLine(line))
    socket.on('error', () => { /* close 事件统一处理 */ })
    socket.on('close', () => {
      this.closed = true
      for (const [, p] of this.pending) p.reject(new BoardError('板卡连接已关闭'))
      this.pending.clear()
      this.onClose?.()
    })
  }

  #onLine(line) {
    if (!line.trim()) return
    let reply
    try {
      reply = JSON.parse(line)
    } catch {
      return // 非 JSON 行忽略（板卡协议不应出现）
    }
    const pending = this.pending.get(reply.id)
    if (!pending) return
    this.pending.delete(reply.id)
    this.boot = reply.boot ?? this.boot
    this.tick = reply.tick ?? this.tick
    if (reply.ok) pending.resolve(reply)
    else pending.reject(new BoardError(`板卡 op=${pending.op} 失败: ${reply.error}`, { op: pending.op, error: reply.error, reply }))
  }

  static async connect(port, host = '127.0.0.1', { timeoutMs = 5000 } = {}) {
    const socket = connect(port, host)
    await once(socket, 'connect', { signal: AbortSignal.timeout(timeoutMs) })
    return new BoardClient(socket)
  }

  /** 发送一个板卡操作；失败抛 BoardError（含板端 error 码，如 board-off / page-crossing）。 */
  request(op, fields = {}, { timeoutMs = 10000 } = {}) {
    if (this.closed) return Promise.reject(new BoardError('板卡连接已关闭', { op }))
    const id = ++this.nextId
    const payload = JSON.stringify({ id, op, ...fields }) + '\n'
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BoardError(`板卡 op=${op} 超时`, { op }))
      }, timeoutMs)
      this.pending.set(id, {
        op,
        resolve: r => { clearTimeout(timer); resolve(r) },
        reject: e => { clearTimeout(timer); reject(e) },
      })
      this.socket.write(payload)
    })
  }

  inspect() { return this.request('inspect') }
  advance(delta) { return this.request('advance', { delta }) }
  regRead(name) { return this.request('reg-read', { name }) }
  regWrite(name, value) { return this.request('reg-write', { name, value }) }
  inject(name, value) { return this.request('inject', { name, value }) }
  readArea(area, offset, count) { return this.request('read', { area, offset, count }) }
  writeArea(area, offset, bytes, cutAfter) {
    const fields = { area, offset, bytes }
    if (cutAfter !== undefined) fields.cutAfter = cutAfter
    return this.request('write', fields)
  }
  erase(offset) { return this.request('erase', { offset }) }
  powerOff() { return this.request('power-off') }
  powerOn() { return this.request('power-on') }

  close() {
    try { this.lines.close() } catch { /* noop */ }
    try { this.socket.destroy() } catch { /* noop */ }
  }
}

/**
 * 启动一个独立板卡进程。port=0 由系统分配动态端口，首行打印 {port}。
 * 返回 { client, child, port, close }；close 会杀进程并等待退出。
 */
export async function spawnBoard({ dataDir, port = 0, boardScript = BENCH_BOARD, env = process.env } = {}) {
  if (!dataDir) throw new Error('spawnBoard 需要 dataDir（绝对路径）')
  const child = spawn(process.execPath, [boardScript, String(port), dataDir], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env,
  })
  const stdout = createInterface({ input: child.stdout })
  let portLine = null
  stdout.on('line', line => {
    if (!portLine) {
      try {
        const msg = JSON.parse(line)
        if (Number.isInteger(msg.port)) portLine = msg.port
      } catch { /* 忽略非端口行 */ }
    }
  })
  const deadline = Date.now() + 10000
  while (portLine === null) {
    if (child.exitCode !== null) throw new Error(`板卡进程提前退出 code=${child.exitCode}`)
    if (Date.now() > deadline) throw new Error('等待板卡端口超时')
    await new Promise(r => setTimeout(r, 20))
  }
  const client = await BoardClient.connect(portLine)
  let closing = false
  const close = async () => {
    if (closing) return
    closing = true
    client.close()
    if (child.exitCode === null) {
      const exited = once(child, 'exit').catch(() => {})
      child.kill('SIGTERM')
      await Promise.race([exited, new Promise(r => setTimeout(r, 2000))])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
    stdout.close()
  }
  return { client, child, port: portLine, close, boardScript }
}
