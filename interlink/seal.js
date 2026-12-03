import {
  createDecipheriv, createCipheriv, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes,
} from 'node:crypto'
import { base64url, shape } from '../federation/contract.js'
import { canonical, hash } from '../federation/wire.js'

const INFO = 'library-custody-sealed-v1'

function base64(value, field, bytes) {
  return base64url(value, field, bytes)
}

function deriveKey(secret, label) {
  return Buffer.from(hkdfSync('sha256', secret, INFO + '\n' + label, Buffer.alloc(0), 32))
}

function x25519Public(value, field) {
  const key = createPublicKey({
    key: Buffer.from(text(value, field), 'base64url'),
    format: 'der', type: 'spki',
  })
  if (key.asymmetricKeyType !== 'x25519') {
    throw new TypeError(field + ' 应为 X25519 公钥')
  }
  return key
}

function text(value, field) {
  if (typeof value !== 'string') {
    throw new TypeError(field + ' 应为 Base64URL 文字')
  }
  return value
}

export function sealPayload(payload, recipientKey, nonce = randomBytes(12)) {
  const recipient = recipientKey.asymmetricKeyType ? recipientKey : x25519Public(recipientKey, 'recipientKey')
  if (recipient.asymmetricKeyType !== 'x25519') {
    throw new TypeError('接收方密封键应为 X25519')
  }
  if (nonce.length !== 12) {
    throw new TypeError('随机数应为 12 字节')
  }
  const ephemeral = generateKeyPairSync('x25519')
  const secret = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient })
  const key = deriveKey(secret, 'payload')
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  const plaintext = Buffer.from(canonical(payload), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    ephemeral: ephemeral.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    nonce: nonce.toString('base64url'),
    tag: tag.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
  }
}

export function openSealed(sealed, recipientPrivateKey) {
  shape(sealed, 'sealed', ['ephemeral', 'nonce', 'tag', 'ciphertext'])
  const ephemeral = x25519Public(sealed.ephemeral, 'sealed.ephemeral')
  const nonce = base64(sealed.nonce, 'sealed.nonce', 12)
  const tag = base64(sealed.tag, 'sealed.tag', 16)
  const ciphertext = Buffer.from(text(sealed.ciphertext, 'sealed.ciphertext'), 'base64url')
  const secret = diffieHellman({ privateKey: recipientPrivateKey, publicKey: ephemeral })
  const key = deriveKey(secret, 'payload')
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  return JSON.parse(plaintext.toString('utf8'))
}

export function sealedDigest(sealed) {
  return hash('library-custody-sealed-v1', sealed)
}
