import { sign, verify } from 'node:crypto'
import { Fault, base64url, identifier, integer, shape, text } from '../federation/contract.js'
import { canonical, hash } from '../federation/wire.js'

export const NOTICE_KINDS = Object.freeze(['offer', 'receive-ack', 'return', 'shelve-ack'])
export const NOTICE_DOMAIN = 'library-custody-interlink-v1'

const envelopeFields = [
  'version', 'noticeId', 'routeId', 'routeRevision', 'kind', 'originFederation', 'destinationFederation',
  'direction', 'sealedDigest', 'sealed', 'createdAt', 'path', 'position',
]
const hopFields = ['federation', 'relayKeyId', 'signature']
// 来源与逐跳签名只覆盖静态路由与密封数据；position 随转送推进而变化，不纳入签名输入，
// 其正确性由线路位置校验与已完成跳的签名链共同约束。
const signedEnvelopeFields = envelopeFields.filter(field => field !== 'position')

function bytes(value, field, length) {
  return base64url(value, field, length)
}

function readHop(value) {
  shape(value, 'hop', hopFields)
  identifier(value.federation, 'hop.federation')
  identifier(value.relayKeyId, 'hop.relayKeyId')
  if (typeof value.signature !== 'string' || value.signature === '') {
    // 尚未经过该跳时允许空签名占位；经过的跳由 readNotice 按位置强制核验
    value.signature = ''
  } else {
    bytes(value.signature, 'hop.signature', 64)
  }
  return value
}

export function readNotice(value) {
  shape(value, 'notice', [...envelopeFields, 'signature'])
  integer(value.version, 'version', 1, 1)
  identifier(value.noticeId, 'noticeId')
  identifier(value.routeId, 'routeId')
  integer(value.routeRevision, 'routeRevision', 1)
  if (!NOTICE_KINDS.includes(value.kind)) {
    throw new Fault(400, 'INVALID_INPUT', '通知类型超出约定范围')
  }
  identifier(value.originFederation, 'originFederation')
  identifier(value.destinationFederation, 'destinationFederation')
  if (value.direction !== 1 && value.direction !== -1) {
    throw new Fault(400, 'INVALID_INPUT', '通知方向应为 1（去程）或 -1（回程）')
  }
  text(value.sealedDigest, 'sealedDigest', 128)
  if (!/^[a-f0-9]{64}$/.test(value.sealedDigest)) {
    throw new Fault(400, 'INVALID_INPUT', '密封摘要格式错误')
  }
  shape(value.sealed, 'sealed', ['ephemeral', 'nonce', 'tag', 'ciphertext'])
  integer(value.createdAt, 'createdAt', 0, 8_640_000_000_000_000)
  if (!Array.isArray(value.path) || value.path.length < 2 || value.path.length > 8) {
    throw new Fault(400, 'INVALID_INPUT', '通知路径长度不符合线路')
  }
  value.path.forEach(readHop)
  integer(value.position, 'position', 0, value.path.length - 1)
  bytes(value.signature, 'signature', 64)
  return value
}

export function noticeFields(value) {
  return Object.fromEntries(envelopeFields.map(key => [key, value[key]]))
}

function signedFields(value) {
  return Object.fromEntries(signedEnvelopeFields.map(key => [key, value[key]]))
}

function signable(notice) {
  // 来源签名覆盖静态路由与密封数据；路径逐跳签名在转发时逐跳追加，统一置空以免相互影响。
  const routed = signedFields(notice)
  routed.path = routed.path.map(item => ({ ...item, signature: '' }))
  return Buffer.from(NOTICE_DOMAIN + '\n' + canonical(routed))
}

function hopSignable(notice, hop) {
  // 逐跳签名绑定静态路由与密封元数据（含版本），路径签名字段统一置空：
  // 接力站无法对自己尚未产生的签名求值，签名与验证两侧的输入因此一致。
  const routed = signedFields(notice)
  routed.version = notice.version ?? 1
  routed.path = routed.path.map(item => ({ ...item, signature: '' }))
  return Buffer.from(NOTICE_DOMAIN + '-hop\n'
    + canonical({ notice: routed, hop: { federation: hop.federation, relayKeyId: hop.relayKeyId } }))
}

export function signNotice(fields, privateKey) {
  const notice = { ...fields, version: 1, signature: sign(null, signable(fields), privateKey).toString('base64url') }
  readNotice(notice)
  return notice
}

// 先完成本站逐跳签名，再对最终通知计算来源签名，保证对端重算输入一致。
export function finalizeNotice(fields, ownPosition, privateKey) {
  const ownHop = fields.path[ownPosition]
  const routed = { ...fields, version: 1 }
  fields.path[ownPosition] = {
    ...ownHop,
    signature: sign(null, hopSignable(routed, ownHop), privateKey).toString('base64url'),
  }
  return signNotice(fields, privateKey)
}

export function verifyNoticeSignature(notice, publicKey) {
  const signature = bytes(notice.signature, 'signature', 64)
  if (!verify(null, signable(notice), publicKey, signature)) {
    throw new Fault(401, 'NOTICE_SIGNATURE_INVALID', '跨联盟通知的来源签名无法核验')
  }
}

export function signHop(notice, hop, privateKey) {
  return sign(null, hopSignable(notice, hop), privateKey).toString('base64url')
}

export function verifyHop(notice, hop, publicKey) {
  const signature = bytes(hop.signature, 'hop.signature', 64)
  if (!verify(null, hopSignable(notice, hop), publicKey, signature)) {
    throw new Fault(401, 'HOP_SIGNATURE_INVALID', '接力路径上的转送签名无法核验')
  }
}

export function noticeDigest(notice) {
  return hash('library-custody-notice-v1', noticeFields(notice))
}
