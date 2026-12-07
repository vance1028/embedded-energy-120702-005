// 已签配置：对契约做规范化哈希，并用 Ed25519 私钥签名。
// 报告内嵌配置清单、签名与公钥，接收端可脱离服务进程验证“沿已签配置”的追溯链。
// 本地教学服务使用 var/keys 下的自管密钥；不依赖外部 PKI。

import { createHash, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify, createPublicKey, createPrivateKey } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function stableSort(value) {
  if (Array.isArray(value)) return value.map(stableSort)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, stableSort(value[k])]))
  }
  return value
}

/** 规范化 JSON（键排序、无空白），用于配置指纹与签名。 */
export function canonicalJson(value) {
  return JSON.stringify(stableSort(value))
}

export function configFingerprint(contract) {
  return createHash('sha256').update(canonicalJson(contract)).digest('hex')
}

const b64 = buf => Buffer.from(buf).toString('base64')
const fromB64 = s => Buffer.from(s, 'base64')

export class Signer {
  constructor({ privateKey, publicKey } = {}) {
    // 允许传入 KeyObject 或 PEM 字符串/Buffer；统一规整为 KeyObject
    if (privateKey) {
      this.privateKey = typeof privateKey === 'string' || Buffer.isBuffer(privateKey)
        ? createPrivateKey(privateKey) : privateKey
    }
    if (publicKey) {
      this.publicKey = typeof publicKey === 'string' || Buffer.isBuffer(publicKey)
        ? createPublicKey(publicKey) : publicKey
    }
  }

  static generate() {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    return new Signer({ privateKey, publicKey })
  }

  /** 从 varDir/keys 加载，不存在则生成并落盘（PEM 被 .gitignore 的 *.pem 覆盖）。 */
  static loadOrCreate(varDir) {
    const keyDir = join(varDir, 'keys')
    const privPath = join(keyDir, 'meter-ed25519-private.pem')
    const pubPath = join(keyDir, 'meter-ed25519-public.pem')
    if (existsSync(privPath) && existsSync(pubPath)) {
      return new Signer({ privateKey: readFileSync(privPath), publicKey: readFileSync(pubPath) })
    }
    mkdirSync(keyDir, { recursive: true })
    const signer = Signer.generate()
    writeFileSync(privPath, signer.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    writeFileSync(pubPath, signer.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 })
    return signer
  }

  get publicKeyB64() {
    return b64(this.publicKey.export({ type: 'spki', format: 'der' }))
  }

  /** 对配置契约签名，返回可嵌入报告的 SignedConfig 清单。 */
  signConfig(contract, { signedAt = new Date().toISOString() } = {}) {
    const canonical = canonicalJson(contract)
    const configId = 'cfg_' + createHash('sha256').update(canonical).digest('hex').slice(0, 16)
    const signature = cryptoSign(null, Buffer.from(canonical, 'utf8'), this.privateKey)
    return {
      schema: 'signed-config/1',
      configId,
      signedAt,
      contract: stableSort(contract),
      canonicalSha256: createHash('sha256').update(canonical).digest('hex'),
      algorithm: 'Ed25519',
      signature: b64(signature),
      signerPublicKey: this.publicKeyB64,
    }
  }
}

/** 验证报告内嵌的已签配置：签名、公钥、指纹三者一致。 */
export function verifySignedConfig(signedConfig) {
  const checks = []
  const fail = (id, detail) => checks.push({ id, ok: false, detail })
  const pass = id => checks.push({ id, ok: true })
  try {
    const canonical = canonicalJson(signedConfig.contract)
    const hash = createHash('sha256').update(canonical).digest('hex')
    if (hash !== signedConfig.canonicalSha256) fail('config-hash', '契约规范化哈希与清单不符')
    else pass('config-hash')
    const expectedId = 'cfg_' + hash.slice(0, 16)
    if (expectedId !== signedConfig.configId) fail('config-id', `configId 应为 ${expectedId}`)
    else pass('config-id')
    const pubKey = createPublicKeyFromB64(signedConfig.signerPublicKey)
    const ok = cryptoVerify(null, Buffer.from(canonical, 'utf8'), pubKey, fromB64(signedConfig.signature))
    if (!ok) fail('config-signature', 'Ed25519 签名验证失败')
    else pass('config-signature')
  } catch (error) {
    fail('config-signature', error.message)
  }
  return { ok: checks.every(c => c.ok), checks }
}

function createPublicKeyFromB64(derB64) {
  return createPublicKey({ key: fromB64(derB64), format: 'der', type: 'spki' })
}

/** 计算任意报告对象的确定性短哈希（用于流水号/板端收据）。 */
export function shortHash(value, bytes = 8) {
  return createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest()
    .subarray(0, bytes)
}
