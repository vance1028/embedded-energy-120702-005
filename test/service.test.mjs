import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMeterService } from '../src/server.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
let service
let base
let varDir

before(async () => {
  varDir = await mkdtemp(join(tmpdir(), 'meter-http-'))
  service = createMeterService({ dataDir: join(root, 'data2'), varDir, port: 0, logger: { log() {}, error() {} } })
  const info = await service.start()
  base = `http://127.0.0.1:${info.port}`
})

after(async () => {
  await service?.close()
})

async function jsonFetch(path, options) {
  const res = await fetch(base + path, options)
  const body = await res.json()
  return { status: res.status, body }
}

test('GET /health 与 /api/config 返回已签配置和板卡状态', async () => {
  const health = await jsonFetch('/health')
  assert.equal(health.status, 200)
  assert.equal(health.body.ok, true)
  assert.equal(health.body.board.connected, true)
  assert.ok(health.body.configId.startsWith('cfg_'))
  const config = await jsonFetch('/api/config')
  assert.equal(config.body.signedConfig.contract.rounding, 'ties-even')
  assert.deepEqual(config.body.intervalUs, [80, 120])
})

test('POST /api/applications 办理 fine-lower 并返回 accepted-degraded 完整报告', async () => {
  const { status, body } = await jsonFetch('/api/applications', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: 'fine-lower', applicationId: 'http-fine-lower' }),
  })
  assert.equal(status, 201)
  assert.equal(body.ok, true)
  const r = body.report
  assert.equal(r.receiver.accepted, true)
  assert.equal(r.status, 'accepted-degraded')
  assert.equal(r.degradation.type, 'fine-plus-peak-lowerbound')
  const usage = r.channels.find(c => c.channelId === 'usage')
  assert.equal(usage.total.hi, null)
  assert.ok(usage.total.lo > 31 && usage.total.lo < 32)
  assert.ok(r.board.activations.some(a => a.verified && String(a.modeId) === '1'))
  assert.equal(r.board.flashReceipt.verified, true)
  // 申请记录可查
  const app = await jsonFetch('/api/applications/http-fine-lower')
  assert.equal(app.body.reportId, r.reportId)
  assert.equal(app.body.status, 'accepted')
})

test('后续同类测量申请：基于已收报告在新窗口申请宽档总量', async () => {
  const first = await jsonFetch('/api/reports')
  const fineReport = first.body.reports.find(r => r.requestId === 'fine-lower')
  assert.ok(fineReport)
  const { status, body } = await jsonFetch('/api/applications', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      applicationId: 'followup-coarse-1',
      window: [39, 55],
      policy: 'coarse-total',
      basedOnReportId: fineReport.reportId,
      note: '同一类测量的后续申请（中载代表段）',
    }),
  })
  assert.equal(status, 201)
  assert.equal(body.report.application.source, 'follow-up-application')
  assert.equal(body.report.policyResolved, 'coarse-total')
  assert.equal(body.report.status, 'accepted-degraded')
  const app = await jsonFetch('/api/applications/followup-coarse-1')
  assert.equal(app.body.basedOnReportId ?? app.body.application?.basedOnReportId, fineReport.reportId)
})

test('POST /api/reports 接收端拒绝篡改合计的报告（凑有利组合）', async () => {
  const list = await jsonFetch('/api/reports')
  const id = list.body.reports[0].reportId
  const got = await jsonFetch(`/api/reports/${id}`)
  const tampered = structuredClone(got.body)
  // 改一个段的区间端点但不改合计 -> 区间审计必须失败
  tampered.channels[0].segments[0].interval.lo += 1
  const res = await jsonFetch('/api/reports', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(tampered),
  })
  assert.equal(res.status, 422)
  assert.equal(res.body.ok, false)
  assert.equal(res.body.verdict.accepted, false)
  assert.ok(res.body.verdict.checks.some(c => c.id.startsWith('interval-audit') && !c.ok))
})

test('GET /api/reports/:id/verify 重新验证签名与全部闸门', async () => {
  const list = await jsonFetch('/api/reports')
  const target = list.body.reports.find(r => r.requestId === 'wide-total') ?? list.body.reports[0]
  const v = await jsonFetch(`/api/reports/${target.reportId}/verify`)
  assert.equal(v.status, 200)
  assert.equal(v.body.verdict.accepted, true)
  assert.equal(v.body.configSignature.ok, true)
})

test('非法申请返回 400 错误结构而非崩溃', async () => {
  const res = await jsonFetch('/api/applications', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ window: [1] }),
  })
  assert.equal(res.status, 400)
  assert.equal(res.body.ok, false)
  assert.match(res.body.error, /window/)
})
