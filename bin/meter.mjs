#!/usr/bin/env node
// 定点计量核联调与报告服务 CLI。
//
// 用法：
//   node bin/meter.mjs serve  [--data data] [--port 8787] [--var-dir var] [--board-port PORT]
//   node bin/meter.mjs run    [--data data] [--request all|record,compare,take] [--var-dir var] [--no-episode]
//   node bin/meter.mjs verify --report var/reports/rpt_xxx.json
//   node bin/meter.mjs generate [--root /workspace]
//   node bin/meter.mjs init-dataset <dir> [--seed 123] [--core saturating|overflow]
import { resolve } from 'node:path'
import { runShift, fmtTotal } from '../src/pipeline.mjs'
import { createMeterService } from '../src/server.mjs'
import { acceptReport } from '../src/report.mjs'
import { verifySignedConfig } from '../src/signing.mjs'
import { BoardClient } from '../src/board-client.mjs'
import { writeDataWaveform, writeData2Dataset, generateFreshDataset } from '../src/dataset-gen.mjs'
import { readFile } from 'node:fs/promises'

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) { args[key] = true }
      else { args[key] = next; i++ }
    } else args._.push(a)
  }
  return args
}

function help() {
  console.log(`定点计量核联调与测量报告服务
用法:
  npm run meter -- serve [--data data] [--port 8787] [--var-dir var] [--board-port <port>]
  npm run meter -- run    [--data data] [--request all|id1,id2] [--var-dir var] [--no-episode]
  npm run meter -- verify --report <report.json>
  npm run meter -- generate [--root .]
  npm run meter -- init-dataset <dir> [--seed N] [--core saturating|overflow]
`)
}

async function cmdServe(args) {
  const dataDir = resolve(args.data ?? 'data')
  const varDir = resolve(args['var-dir'] ?? 'var')
  const port = Number(args.port ?? 8787)
  let board = null
  if (args['board-port']) {
    const client = await BoardClient.connect(Number(args['board-port']))
    board = { client, port: Number(args['board-port']), close: () => client.close() }
  }
  const service = createMeterService({ dataDir, varDir, port, board, spawn: !args['board-port'] })
  const info = await service.start()
  console.log(JSON.stringify({ event: 'METER_READY', port: info.port, dataDir, http: `http://127.0.0.1:${info.port}/` }))
  const shutdown = async () => {
    console.log('\n正在关闭服务…')
    await service.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

async function cmdRun(args) {
  const dataDir = resolve(args.data ?? 'data')
  const varDir = resolve(args['var-dir'] ?? 'var')
  const requestIds = args.request ?? 'all'
  const episode = !args['no-episode']
  const { reports } = await runShift({ dataDir, varDir, requestIds, episode, log: m => console.log(m) })
  console.log('\n=== 办理结果摘要 ===')
  for (const r of reports) {
    console.log(`\n报告 ${r.reportId}  [${r.kind}] status=${r.status} policy=${r.policyResolved}`)
    console.log(`  申请: ${r.application.requestId} window=${JSON.stringify(r.application.window)} 配置=${r.configId}`)
    for (const ch of r.channels) {
      console.log(`  通道 ${ch.channelId}(${ch.role}): 合计 ${fmtTotal(ch.total)}`)
      for (const s of ch.segments) {
        console.log(`    - ${s.phaseId ?? s.segmentId} ${JSON.stringify(s.range)} mode=${s.modeId} N=${s.slot.counterEnd} kind=${s.intervalKind} interval=${JSON.stringify(s.interval)}`)
      }
    }
    if (r.degradation) console.log(`  降级: ${r.degradation.type} (许可依据=${r.degradation.permittedBy ?? '比较/校验'})`)
    console.log(`  参考校验 usable=${r.validation.referenceUsableAsValidation}: ${r.validation.verdicts.map(v => `${v.reference.source}[${v.reference.start},${v.reference.end})=${v.verdict}${v.usable ? '*' : ''}`).join('; ')}`)
    if (r.board?.flashReceipt?.verified) console.log(`  Flash 收据已写并读回校验 @0x${r.board.flashReceipt.offset.toString(16)}`)
  }
  console.log(`\n报告 JSON 已存入 ${varDir}/reports/`)
}

async function cmdVerify(args) {
  if (!args.report) throw new Error('需要 --report <path>')
  const report = JSON.parse(await readFile(resolve(args.report), 'utf8'))
  const verdict = acceptReport(report)
  const sig = verifySignedConfig(report.signedConfig)
  console.log(JSON.stringify({ reportId: report.reportId, accepted: verdict.accepted, status: verdict.status, verdict, signature: sig }, null, 2))
  if (!verdict.accepted) process.exitCode = 1
}

async function cmdGenerate(args) {
  const root = resolve(args.root ?? '.')
  await writeDataWaveform(root)
  await writeData2Dataset(root)
  console.log('数据集生成完成')
}

async function cmdInitDataset(args) {
  const dir = args._[0]
  if (!dir) throw new Error('用法: init-dataset <dir> [--seed N] [--core saturating|overflow]')
  const out = resolve(dir)
  const ds = await generateFreshDataset(out, { seed: args.seed ? Number(args.seed) : undefined, coreKind: args.core ?? 'saturating' })
  console.log(`已生成全新合成数据集: ${ds.dir}（${ds.waveform.channels[0].codes.length} 样点, core=${ds.contract.accumulator.kind}, 配置指纹见 contract）`)
}

const args = parseArgs(process.argv.slice(2))
const command = args._[0] ?? 'serve'
try {
  if (command === 'serve') await cmdServe(args)
  else if (command === 'run') await cmdRun(args)
  else if (command === 'verify') await cmdVerify(args)
  else if (command === 'generate') await cmdGenerate(args)
  else if (command === 'init-dataset') await cmdInitDataset(args)
  else { help(); process.exit(1) }
} catch (error) {
  console.error('ERROR:', error.message)
  if (args.debug) console.error(error.stack)
  process.exit(1)
}
