// 本地定点计量报告服务（Node 内置 http，无第三方依赖）。
//
// 路由：
//   GET  /health                         健康/板卡状态
//   GET  /                               服务说明（JSON）
//   GET  /api/config                     当前已签配置清单
//   GET  /api/board/inspect              板卡 inspect 代理
//   GET  /api/applications               申请列表
//   POST /api/applications               提交测量申请（默认立即真实办理并返回报告）
//   GET  /api/applications/:id           申请详情
//   POST /api/applications/:id/run       运行已创建的申请
//   GET  /api/reports                    报告列表（摘要）
//   GET  /api/reports/:id                报告全文
//   GET  /api/reports/:id/verify         重新校验签名/区间/降级闸门
//   POST /api/reports                    接收外部报告 bundle（接收端校验，拒绝篡改/未生效降级）
//
// POST /api/applications body 示例：
//   { "requestId": "fine-lower", "policy": "auto", "window":[10,55],
//     "basedOnReportId": "rpt_...", "run": true }

import { createServer } from 'node:http'
import { loadDataset } from './dataset.mjs'
import { Signer, verifySignedConfig } from './signing.mjs'
import { ReportStore, ApplicationStore, acceptReport } from './report.mjs'
import { BoardLink } from './board-link.mjs'
import { spawnBoard } from './board-client.mjs'
import { MeterRunner, resolvePolicy } from './pipeline.mjs'
import { makeId } from './util.mjs'

const MAX_BODY = 4 * 1024 * 1024

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

export function createMeterService(options = {}) {
  const {
    dataDir,
    varDir = null,
    port = 0,
    host = '127.0.0.1',
    signer = null,
    spawn = true,
    board = null, // 可注入已启动的 { client, close }
    logger = console,
  } = options
  if (!dataDir) throw new Error('createMeterService 需要 dataDir')

  const stores = {
    reports: null,
    applications: null,
  }
  let dataset = null
  let activeSigner = signer
  let boardHandle = board
  let link = null
  let runner = null
  let started = false

  const server = createServer((req, res) => handle(req, res))

  function sendJson(res, status, body) {
    const payload = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) })
    res.end(payload)
  }

  async function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', chunk => {
        size += chunk.length
        if (size > MAX_BODY) {
          reject(new Error('body-too-large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (chunks.length === 0) return resolve({})
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch (e) { reject(new Error('invalid-json')) }
      })
      req.on('error', reject)
    })
  }

  function findShiftRequest(requestId) {
    return dataset.shift.requests.find(r => r.id === requestId) ?? null
  }

  /** 把 HTTP body 归一化为办理请求规格。 */
  function normalizeRequest(body) {
    if (body.request && typeof body.request === 'object') {
      return { ...body.request, _source: body.request._source ?? 'http-body' }
    }
    const base = body.requestId ? findShiftRequest(body.requestId) : null
    const window = body.window ?? base?.window
    if (!Array.isArray(window) || window.length !== 2) {
      throw new HttpError(400, '申请必须提供 window:[start,end]，或提供数据目录 shift.json 中存在的 requestId')
    }
    return {
      id: body.requestId ?? body.applicationId ?? makeId('req'),
      at: body.at ?? base?.at ?? null,
      window,
      minQuantum: body.minQuantum ?? base?.minQuantum ?? null,
      acceptLower: body.acceptLower ?? base?.acceptLower ?? false,
      acceptCoarse: body.acceptCoarse ?? base?.acceptCoarse ?? false,
      policy: body.policy ?? base?.policy ?? null,
      _source: body.basedOnReportId ? 'follow-up-application' : (base ? 'shift.json#requests' : 'http-body'),
      basedOnReportId: body.basedOnReportId ?? null,
      note: body.note ?? null,
    }
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`)
    const path = url.pathname
    try {
      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, {
          ok: true, service: 'fixed-point-meter', time: new Date().toISOString(),
          dataDir, board: boardHandle ? { port: boardHandle.port ?? null, boot: link?.client.boot, tick: link?.client.tick, connected: !!link && !link.client.closed } : null,
          configId: runner?.signedConfig?.configId ?? null,
        })
      }
      if (req.method === 'GET' && path === '/') {
        return sendJson(res, 200, {
          service: 'fixed-point-meter-report-service',
          endpoints: ['GET /health', 'GET /api/config', 'GET /api/board/inspect', 'GET /api/applications', 'POST /api/applications', 'GET /api/applications/:id', 'POST /api/applications/:id/run', 'GET /api/reports', 'GET /api/reports/:id', 'GET /api/reports/:id/verify', 'POST /api/reports'],
          dataDir,
        })
      }
      if (!started) return sendJson(res, 503, { ok: false, error: 'service-starting' })

      if (req.method === 'GET' && path === '/api/config') {
        return sendJson(res, 200, { signedConfig: runner.signedConfig, modes: dataset.contract.modes, intervalUs: dataset.contract.intervalUs, rounding: dataset.contract.rounding })
      }
      if (req.method === 'GET' && path === '/api/board/inspect') {
        return sendJson(res, 200, await link.inspect())
      }
      if (req.method === 'GET' && path === '/api/applications') {
        return sendJson(res, 200, { applications: await stores.applications.list() })
      }
      if (req.method === 'POST' && path === '/api/applications') {
        const body = await readBody(req)
        const spec = normalizeRequest(body)
        const appId = body.applicationId ?? makeId('app')
        if (body.run === false) {
          const record = { applicationId: appId, request: spec, status: 'created', createdAt: new Date().toISOString(), basedOnReportId: spec.basedOnReportId }
          await stores.applications.put(appId, record)
          return sendJson(res, 201, { application: record })
        }
        const report = await runner.runRequest(spec, { policyOverride: body.policy && body.policy !== spec.policy ? body.policy : null, applicationId: appId })
        return sendJson(res, 201, { ok: true, applicationId: appId, report })
      }
      const appRunMatch = path.match(/^\/api\/applications\/([^/]+)\/run$/)
      if (req.method === 'POST' && appRunMatch) {
        const app = await stores.applications.get(decodeURIComponent(appRunMatch[1]))
        if (!app) return sendJson(res, 404, { ok: false, error: 'application-not-found' })
        const spec = app.request ?? app
        const report = await runner.runRequest(spec, { applicationId: app.applicationId })
        return sendJson(res, 200, { ok: true, applicationId: app.applicationId, report })
      }
      const appMatch = path.match(/^\/api\/applications\/([^/]+)$/)
      if (req.method === 'GET' && appMatch) {
        const app = await stores.applications.get(decodeURIComponent(appMatch[1]))
        if (!app) return sendJson(res, 404, { ok: false, error: 'application-not-found' })
        return sendJson(res, 200, app)
      }
      if (req.method === 'GET' && path === '/api/reports') {
        const all = await stores.reports.list()
        return sendJson(res, 200, {
          reports: all.map(r => ({
            reportId: r.reportId, kind: r.kind, createdAt: r.createdAt, status: r.status,
            policyResolved: r.policyResolved, requestId: r.application?.requestId, window: r.application?.window,
            configId: r.configId, degradation: r.degradation?.type ?? null,
            totals: (r.channels ?? []).map(c => ({ channelId: c.channelId, total: c.total })),
          })),
        })
      }
      const verifyMatch = path.match(/^\/api\/reports\/([^/]+)\/verify$/)
      if (req.method === 'GET' && verifyMatch) {
        const report = await stores.reports.get(decodeURIComponent(verifyMatch[1]))
        if (!report) return sendJson(res, 404, { ok: false, error: 'report-not-found' })
        return sendJson(res, 200, { reportId: report.reportId, verdict: acceptReport(report), configSignature: verifySignedConfig(report.signedConfig) })
      }
      const reportMatch = path.match(/^\/api\/reports\/([^/]+)$/)
      if (req.method === 'GET' && reportMatch) {
        const report = await stores.reports.get(decodeURIComponent(reportMatch[1]))
        if (!report) return sendJson(res, 404, { ok: false, error: 'report-not-found' })
        return sendJson(res, 200, report)
      }
      if (req.method === 'POST' && path === '/api/reports') {
        const bundle = await readBody(req)
        const verdict = acceptReport(bundle)
        if (!verdict.accepted) return sendJson(res, 422, { ok: false, verdict })
        const id = bundle.reportId ?? makeId('rpt')
        const existing = await stores.reports.get(id)
        if (!existing) await stores.reports.put(id, bundle)
        return sendJson(res, 201, { ok: true, reportId: id, idempotent: !!existing, verdict })
      }
      return sendJson(res, 404, { ok: false, error: 'not-found', path })
    } catch (error) {
      const status = error.status ?? (error.message === 'invalid-json' ? 400 : error.message === 'body-too-large' ? 413 : 500)
      if (status >= 500) logger.error?.('[meter-service]', error.stack ?? error.message)
      return sendJson(res, status, { ok: false, error: error.message })
    }
  }

  async function start() {
    dataset = await loadDataset(dataDir)
    activeSigner = activeSigner ?? Signer.loadOrCreate(varDir ?? join(process.cwd(), 'var'))
    stores.reports = new ReportStore(varDir ?? join(process.cwd(), 'var'))
    stores.applications = new ApplicationStore(varDir ?? join(process.cwd(), 'var'))
    if (spawn && !boardHandle) {
      boardHandle = await spawnBoard({ dataDir })
    }
    if (!boardHandle?.client) throw new Error('服务需要板卡连接（spawn=true 或注入 board）')
    link = new BoardLink(boardHandle.client, dataset.boardSpec)
    runner = new MeterRunner({ dataset, varDir: varDir ?? join(process.cwd(), 'var'), signer: activeSigner, link, reportStore: stores.reports, appStore: stores.applications, logger })
    await link.inspect()
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, resolve)
    })
    started = true
    return { port: server.address().port, host, server, runner, link, board: boardHandle }
  }

  async function close() {
    try { await new Promise(r => server.close(r)) } catch { /* noop */ }
    if (spawn && boardHandle && boardHandle.close) await boardHandle.close().catch(() => {})
    else link?.close()
    started = false
  }

  return { server, start, close, get runner() { return runner }, get link() { return link }, get dataset() { return dataset }, get signer() { return activeSigner }, stores }
}
