import { Fault, CROSS_OPERATIONS, readEnvelope } from '../federation/contract.js'
import { authenticate } from '../federation/directory.js'
import { requestDigest, signResponse } from '../federation/wire.js'

function failure(error) {
  const { code, message, details } = error
  return details === undefined ? { code, message } : { code, message, details }
}

export function crossReceiver(directory, relay, register, interlink, clock) {
  return async envelope => {
    const signature = readEnvelope(envelope)
    const now = clock()
    const actor = authenticate(envelope, signature, directory, now)
    const response = {
      version: 1,
      audience: directory.audience,
      recipient: actor.id,
      messageId: envelope.messageId,
      action: envelope.action,
      issuedAt: now,
      requestDigest: requestDigest(envelope),
    }
    let status
    let result
    try {
      if (CROSS_OPERATIONS.includes(envelope.action)) {
        const committed = register.commit(actor, envelope)
        if (!committed.repeated) {
          const delivery = await interlink.publish(
            noticeKind(envelope.action),
            committed.transfer,
            committed.route,
            committed.receipt.sequence,
          )
          result = {
            receipt: committed.receipt,
            noticeId: delivery.notice.noticeId,
            delivery: delivery.queued
              ? { state: 'queued', reason: delivery.reason ?? 'PARTITION' }
              : { state: 'delivered', upstreamStatus: delivery.status },
          }
        } else {
          result = committed
        }
        status = committed.repeated ? 200 : 201
      } else {
        result = register.query(actor, envelope)
        status = 200
      }
    } catch (error) {
      if (!(error instanceof Fault)) {
        throw error
      }
      return {
        status: error.status,
        body: signResponse({ ...response, status: error.status, error: failure(error) }, relay),
      }
    }
    return { status, body: signResponse({ ...response, status, result }, relay) }
  }
}

function noticeKind(action) {
  switch (action) {
    case 'cross-dispatch': return 'offer'
    case 'cross-receive': return 'receive-ack'
    case 'cross-return': return 'return'
    case 'cross-shelve': return 'shelve-ack'
    default: throw new TypeError('未知跨联盟操作')
  }
}
