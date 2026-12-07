import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const cli = join(root, 'bin', 'meter.mjs')

function runCli(args, { timeoutMs = 60000 } = {}) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', d => { stdout += d })
  child.stderr.on('data', d => { stderr += d })
  const done = once(child, 'exit')
  return { child, done, get stdout() { return stdout }, get stderr() { return stderr }, timeoutMs }
}

test('CLI run：对 data2 的 wide-total 真实办理并落盘报告；verify 可复验', { timeout: 90000 }, async () => {
  const varDir = await mkdtemp(join(tmpdir(), 'meter-cli-'))
  const run = runCli(['run', '--data', join(root, 'data2'), '--request', 'wide-total', '--no-episode', '--var-dir', varDir])
  const [code] = await run.done
  assert.equal(code, 0, `CLI 退出码 ${code}\nSTDERR: ${run.stderr}\nSTDOUT: ${run.stdout}`)
  assert.match(run.stdout, /\[request:wide-total\].*status=accepted-degraded/)
  const files = await readdir(join(varDir, 'reports'))
  assert.equal(files.length, 1)
  const reportPath = join(varDir, 'reports', files[0])
  const report = JSON.parse(await readFile(reportPath, 'utf8'))
  assert.equal(report.degradation.type, 'coarse-total')
  assert.equal(report.board.flashReceipt.verified, true)

  const verify = runCli(['verify', '--report', reportPath])
  const [vcode] = await verify.done
  assert.equal(vcode, 0, verify.stderr)
  const out = JSON.parse(verify.stdout.slice(verify.stdout.indexOf('{')))
  assert.equal(out.accepted, true)
  assert.equal(out.status, 'accepted-degraded')
  assert.equal(out.signature.ok, true)
})

test('CLI serve：启动 HTTP 服务并输出 METER_READY，/health 可用后关闭', { timeout: 30000 }, async () => {
  const varDir = await mkdtemp(join(tmpdir(), 'meter-cli-serve-'))
  const child = spawn(process.execPath, [cli, 'serve', '--data', join(root, 'data'), '--port', '0', '--var-dir', varDir], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', d => { stdout += d })
  child.stderr.on('data', d => { stderr += d })
  try {
    const deadline = Date.now() + 20000
    let port = null
    while (Date.now() < deadline && port === null) {
      const m = stdout.match(/METER_READY.*?"port":(\d+)/)
      if (m) port = Number(m[1])
      else await new Promise(r => setTimeout(r, 50))
    }
    assert.ok(port, `未收到 METER_READY；stdout=${stdout} stderr=${stderr}`)
    const res = await fetch(`http://127.0.0.1:${port}/health`)
    assert.equal(res.status, 200)
    const health = await res.json()
    assert.equal(health.ok, true)
    child.kill('SIGTERM')
    await once(child, 'exit')
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
  }
})
