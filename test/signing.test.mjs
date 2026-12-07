import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Signer, verifySignedConfig, canonicalJson, configFingerprint } from '../src/signing.mjs'
import { validateContract } from '../src/dataset.mjs'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const contract = JSON.parse(await readFile(join(root, 'data', 'contract.json'), 'utf8'))
validateContract(contract)

test('Ed25519 配置签名与验证闭环', () => {
  const signer = Signer.generate()
  const signed = signer.signConfig(contract)
  assert.match(signed.configId, /^cfg_[0-9a-f]{16}$/)
  assert.equal(signed.canonicalSha256, configFingerprint(contract))
  const verdict = verifySignedConfig(signed)
  assert.equal(verdict.ok, true, verdict.checks.filter(c => !c.ok).map(c => c.detail).join('; '))
  // 篡改契约后验签失败
  const tampered = JSON.parse(JSON.stringify(signed))
  tampered.contract.rounding = 'trunc'
  assert.equal(verifySignedConfig(tampered).ok, false)
})

test('Signer 密钥落盘后可被新实例从 PEM 重新加载并继续签名（跨进程场景）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'meter-keys-'))
  try {
    const first = Signer.loadOrCreate(dir)
    const s1 = first.signConfig(contract)
    // 模拟第二个进程：从 PEM 文件加载（构造器必须把 PEM 规整为 KeyObject）
    const second = Signer.loadOrCreate(dir)
    const s2 = second.signConfig(contract)
    assert.equal(s2.configId, s1.configId)
    assert.equal(s2.signerPublicKey, s1.signerPublicKey)
    assert.equal(verifySignedConfig(s2).ok, true)
    // 同一密钥对签名可被同一公钥验证
    assert.equal(verifySignedConfig({ ...s2, signature: s1.signature }).ok, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('canonicalJson 键排序使配置指纹与键顺序无关', () => {
  const a = { b: 1, a: { y: 2, x: 3 } }
  const b = { a: { x: 3, y: 2 }, b: 1 }
  assert.equal(canonicalJson(a), canonicalJson(b))
})
