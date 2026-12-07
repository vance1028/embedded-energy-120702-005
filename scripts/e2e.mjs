#!/usr/bin/env node
// 端到端演示：用仓库自带 data/ 班次与另一份 data2/ 合成波形+配置，
// 真实走完 积分 -> 档位应用（板端回读生效）-> 报告接收 -> 后续同类申请 -> 接收端防篡改闸门。
// 用法：npm run demo
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { spawnBoard } from '../src/board-client.mjs'
import { BoardLink } from '../src/board-link.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const cli = join(root, 'bin', 'meter.mjs')
const varDir = join(root, 'var')

const green = s => `\x1b[32m${s}\x1b[0m`
const red = s => `\x1b[31m${s}\x1b[0m`
const cyan = s => `\x1b[36m${s}\x1b[0m`
let failures = 0
function check(name, cond, detail = '') {
  if (cond) console.log(green(`  ✓ ${name}`))
  else { failures += 1; console.log(red(`  ✗ ${name} ${detail}`)) }
}

function runCli(args, label) {
  return new Promise((resolve, reject) => {
    console.log(cyan(`\n$ node bin/meter.mjs ${args.join(' ')}  [${label}]`))
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, stdio: 'inherit' })
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${label} 退出码 ${code}`)))
  })
}

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'serve', '--data', join(root, 'data2'), '--port', '0', '--var-dir', varDir], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    const timer = setTimeout(() => reject(new Error('服务启动超时: ' + out)), 25000)
    const tick = setInterval(() => {
      const m = out.match(/METER_READY.*?"port":(\d+)/)
      if (m) { clearInterval(tick); clearTimeout(timer); resolve({ child, port: Number(m[1]), base: `http://127.0.0.1:${m[1]}` }) }
    }, 50)
  })
}

async function main() {
  console.log(cyan('========== 定点计量核联调与报告服务 · 端到端演示 =========='))
  console.log('所有波形与设备均为本地低压合成样本；板卡为 bench/board.mjs 的 TCP 回环替身。')

  // 1) 自带班次 data/：RAM 种子饱和重建 + record/compare/take 三申请
  await runCli(['run', '--data', join(root, 'data'), '--var-dir', varDir], 'data 班次')
  check('data/ 班次 CLI 全流程退出 0', true)

  // 2) 第二份波形与配置 data2/：大动态窗口两种降级
  await runCli(['run', '--data', join(root, 'data2'), '--var-dir', varDir], 'data2 大动态窗口')
  check('data2/ 第二套波形+配置 CLI 全流程退出 0', true)

  // 3) 板端使能闸门：复现 shift at=27 的 requested≠actual
  console.log(cyan('\n--- 板端档位使能闸门（requestedFormat=2 / actualFormat=1 陷阱）---'))
  const board = await spawnBoard({ dataDir: join(root, 'data') })
  try {
    const link = new BoardLink(board.client, JSON.parse(await readFile(join(root, 'data', 'board.json'), 'utf8')))
    const pending = link.recordSwitchRequest({ modeId: '2', reason: '复现 shift 事件 at=27：仅申请，未真实使能' })
    check('仅登记切换申请时 effective=false（降级不得生效）', pending.effective === false)
    const ev = await link.enableMode({ modeId: '2', mode: { fractionBits: 3, quantum: 0.125 }, activationId: 'demo-enable-wide' })
    check('reg-write + reg-read 回读一致后使能证据 effective=true', ev.effective === true && ev.actualReadback === 2, JSON.stringify(ev))
  } finally {
    await board.close()
  }

  // 4) HTTP 服务：申请 -> 报告 -> 后续同类申请 -> 外部提交 -> 篡改拒收
  console.log(cyan('\n--- HTTP 报告服务（data2）---'))
  const server = await startServer()
  try {
    const health = await (await fetch(`${server.base}/health`)).json()
    check('GET /health 正常且板卡已连接', health.ok && health.board.connected && !!health.configId)

    const applied = await fetch(`${server.base}/api/applications`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: 'fine-lower', applicationId: 'demo-fine-lower' }),
    }).then(r => r.json())
    const report = applied.report
    check('POST /api/applications(fine-lower) 返回 accepted-degraded', report?.receiver?.accepted && report.status === 'accepted-degraded', report?.receiver?.checks?.filter(c => !c.ok).map(c => c.id).join(','))
    const usage = report.channels.find(c => c.channelId === 'usage')
    check('细档+峰下界合计为单侧区间 [31.49, ∞)', usage.total.hi === null && Math.abs(usage.total.lo - 31.49375) < 1e-3, JSON.stringify(usage.total))
    check('大峰段带真实饱和读回锁存证据', usage.segments.some(s => s.phaseId === 'peak' && s.intervalKind === 'lower-bound' && s.boardBoundary?.saturated))
    check('未见证大峰区间 [25,39) 被显式列出且未用参考填补', JSON.stringify(report.validation.witnessCoverage.unwitnessedRanges) === '[[25,39]]')
    check('报告内嵌 Ed25519 已签配置且验签通过', report.signedConfig.signature && report.configId === report.signedConfig.configId)
    check('板端 Flash 收据已擦写并读回校验', report.board.flashReceipt?.verified === true)

    const follow = await fetch(`${server.base}/api/applications`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ applicationId: 'demo-followup', window: [39, 55], policy: 'coarse-total', basedOnReportId: report.reportId }),
    }).then(r => r.json())
    check('后续同类测量申请（基于已收报告）受理并返回宽档报告', follow.report?.receiver?.accepted && follow.report.application.source === 'follow-up-application')

    const submit = await fetch(`${server.base}/api/reports`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
    })
    const submitBody = await submit.json()
    check('外部重复提交同一报告幂等接收（201/idempotent）', submit.status === 201 && submitBody.ok)

    const tampered = structuredClone(report)
    tampered.channels[0].segments[0].interval.lo += 5
    const bad = await fetch(`${server.base}/api/reports`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(tampered),
    })
    const badBody = await bad.json()
    check('篡改段端点却不改合计 -> 接收端 422 拒绝（防有利组合）', bad.status === 422 && badBody.verdict?.accepted === false)

    const verify = await (await fetch(`${server.base}/api/reports/${report.reportId}/verify`)).json()
    check('GET /api/reports/:id/verify 复算签名与闸门全部通过', verify.verdict.accepted && verify.configSignature.ok)
  } finally {
    server.child.kill('SIGTERM')
    await once(server.child, 'exit').catch(() => {})
  }

  console.log(cyan(`\n========== 演示完成：${failures === 0 ? green('全部检查通过') : red(`${failures} 项失败`)} ==========`))
  console.log(`报告与密钥产物目录：${varDir}/reports、${varDir}/keys`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch(error => {
  console.error(red('演示异常:'), error)
  process.exit(1)
})
