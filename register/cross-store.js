import { Fault } from '../federation/contract.js'
import { hash } from '../federation/wire.js'
import {
  applyCrossOperation, applyRemoteNotice, crossParticipants, crossReceipt, initialCrossTransfer,
} from '../exchange/cross-custody.js'
import { crossActivityPage, crossView } from '../exchange/cross-visibility.js'
import { transaction } from './schema.js'
import { verifyCrossRegister } from './cross-integrity.js'

function crossGenesis(federation) {
  return hash('library-custody-cross-origin-v1', federation)
}

function crossEventHash(federation, sequence, previousHash, payload) {
  return hash('library-custody-cross-event-v1', { federation, sequence, previousHash, payload })
}

function decodeTransfer(row) {
  return row && { crossId: row.cross_id, ...JSON.parse(row.state) }
}

export class CrossRegister {
  constructor(db, sql, agreement, clock) {
    this.db = db
    this.sql = sql
    this.agreement = agreement
    this.clock = clock
    this.agreementDigest = hash('library-interlink-policy-v1', {
      self: agreement.self.federation,
      routes: [...agreement.routes.values()].map(route => ({ id: route.id, revision: route.revision, state: route.state })),
    })
    transaction(db, true, () => {
      const stored = sql.crossIdentity.get()
      if (!stored) {
        sql.insertCrossIdentity.run(agreement.self.federation, this.agreementDigest)
      } else if (stored.self_federation !== agreement.self.federation) {
        throw new Error('跨联盟台账与本联盟标识不匹配')
      } else if (stored.agreement_revision_digest !== this.agreementDigest) {
        sql.updateCrossIdentity.run(this.agreementDigest)
      }
    })
  }

  requireRoute(routeId, expectedRevision) {
    const route = this.agreement.routes.get(routeId)
    if (!route) {
      throw new Fault(403, 'ROUTE_UNKNOWN', '链路协定不包含该线路')
    }
    if (expectedRevision !== undefined && expectedRevision !== route.revision) {
      throw new Fault(409, 'ROUTE_REVISION', '线路版本已经变化，请按当前协定重试', {
        current: route.revision,
      })
    }
    return route
  }

  storeEvent(transfer, entry, previous, sender, messageId, noticeId, kind) {
    const { sql, agreement } = this
    const prior = sql.crossHead.get()
    const sequence = (prior?.sequence ?? 0) + 1
    const previousHash = prior?.event_hash ?? crossGenesis(agreement.self.federation)
    const payload = {
      next: transfer,
      receipt: entry.receipt,
      participants: entry.participants,
      sender,
      messageId: messageId ?? null,
      noticeId: noticeId ?? null,
      kind,
    }
    const eventDigest = crossEventHash(agreement.self.federation, sequence, previousHash, payload)
    sql.insertCrossEvent.run(sequence, transfer.crossId, transfer.revision, sender,
      messageId ?? null, noticeId ?? null, kind, previousHash, eventDigest, JSON.stringify(payload))
    for (const member of entry.participants) {
      sql.addCrossAccess.run(member, sequence)
    }
    return { sequence, eventDigest, payload }
  }

  persist(transfer, previous, actor, envelope, route, noticeId, kind, now) {
    const { sql } = this
    const exists = sql.crossTransfer.get(transfer.crossId)
    if (!exists) {
      sql.insertCrossTransfer.run(transfer.crossId, transfer.transferId, transfer.routeId,
        transfer.copyId, JSON.stringify(transfer), transfer.revision)
    } else if (sql.changeCrossTransfer.run(JSON.stringify(transfer), transfer.revision,
      transfer.crossId, previous.revision).changes !== 1) {
      throw new Error('跨联盟调书版本更新失败')
    }
    const receipt = envelope ? crossReceipt(transfer, envelope, now, route.revision) : {
      action: kind,
      crossId: transfer.crossId,
      transferId: transfer.transferId,
      routeId: transfer.routeId,
      revision: transfer.revision,
      phase: transfer.phase,
      holder: transfer.holder,
      condition: transfer.condition,
      noticeState: transfer.noticeState,
      acceptedAt: now,
      policyRevision: route.revision,
    }
    const entry = { receipt, participants: crossParticipants(transfer) }
    const stored = this.storeEvent(transfer, entry, previous, actor, envelope?.messageId, noticeId, kind)
    return { ...receipt, sequence: stored.sequence, eventDigest: stored.eventDigest }
  }

  // 馆站经本接力站发起的跨联盟写操作。
  commit(actor, envelope) {
    const { sql, db, agreement } = this
    const now = this.clock()
    return transaction(db, true, () => {
      const { action, body, messageId } = envelope
      const prior = sql.crossMessage.get(actor.id, messageId)
      if (prior) {
        const payload = JSON.parse(prior.payload)
        return { receipt: { ...payload.receipt, sequence: prior.sequence, eventDigest: prior.event_hash }, repeated: true }
      }
      const route = this.requireRoute(body.routeId)
      const role = route.transit ? 'transit'
        : route.origin.federation === agreement.self.federation ? 'origin' : 'destination'
      if (role === 'transit') {
        throw new Fault(403, 'ROUTE_TRANSIT_ONLY', '代转线路不受理馆站业务消息')
      }
      let row
      if (action === 'cross-dispatch') {
        if (role !== 'origin') {
          throw new Fault(403, 'ROUTE_DIRECTION', '跨联盟发运只能由原联盟发起')
        }
        row = sql.crossTransferByRef.get(body.transferId, body.routeId)
        if (row) {
          throw new Fault(409, 'CROSS_TRANSFER_EXISTS', '该线路上的调书编号已经使用')
        }
      } else {
        row = sql.crossTransferByRef.get(body.transferId, body.routeId)
        if (!row) {
          throw new Fault(404, 'CROSS_UNAVAILABLE', '跨联盟调书尚未在本接力站建立')
        }
      }
      const previous = decodeTransfer(row)
      let transfer
      if (action === 'cross-dispatch') {
        transfer = initialCrossTransfer('origin', {
          crossId: agreement.self.federation + '/' + body.transferId,
          transferId: body.transferId,
          routeId: route.id,
          routeRevision: route.revision,
          owner: actor.id,
          borrower: route.origin.borrower,
          returnHubs: route.destination.returnHubs,
          copyId: body.copyId,
          label: null,
          originFederation: route.origin.federation,
          destinationFederation: route.destination.federation,
        }, now)
      } else {
        transfer = previous
      }
      const outcome = applyCrossOperation(transfer, actor, envelope, role, route, now)
      const next = outcome.transfer ?? outcome
      const receipt = this.persist(next, transfer, actor.id, envelope, route, null, action, now)
      return { receipt, repeated: false, transfer: next, route, role, previous: transfer }
    })
  }

  // 对端接力站密封通知在本侧落账。
  ingestNotice(kind, facts, notice, route, now) {
    const { sql, db } = this
    return transaction(db, true, () => {
      const crossId = facts.crossId
      const row = sql.crossTransfer.get(crossId)
      if (kind === 'offer') {
        if (row) {
          return { repeated: true, transfer: decodeTransfer(row) }
        }
        const transfer = initialCrossTransfer('destination', {
          crossId,
          transferId: facts.transferId,
          routeId: route.id,
          routeRevision: route.revision,
          owner: facts.owner,
          borrower: facts.borrower,
          returnHubs: facts.returnHubs,
          copyId: facts.copyId,
          label: facts.label,
          originFederation: notice.originFederation,
          destinationFederation: notice.destinationFederation,
        }, now)
        const receipt = this.persist(transfer, transfer, notice.path[0].federation, null, route,
          notice.noticeId, 'offer', now)
        return { repeated: false, transfer, receipt }
      }
      if (!row) {
        throw new Fault(409, 'CROSS_UNAVAILABLE', '通知引用的跨联盟调书不存在')
      }
      const previous = decodeTransfer(row)
      const next = applyRemoteNotice(previous, kind, facts, now)
      const receipt = this.persist(next, previous, notice.path[0].federation, null, route,
        notice.noticeId, kind, now)
      return { repeated: false, transfer: next, receipt }
    })
  }

  getByRef(transferId, routeId) {
    return decodeTransfer(this.sql.crossTransferByRef.get(transferId, routeId))
  }

  get(crossId) {
    return decodeTransfer(this.sql.crossTransfer.get(crossId))
  }

  query(actor, envelope) {
    const { sql, db } = this
    const { action, body } = envelope
    return transaction(db, false, () => {
      if (action === 'cross-receipt') {
        const entry = sql.crossMessage.get(actor.id, body.messageId)
        if (!entry) {
          throw new Fault(404, 'RECEIPT_UNAVAILABLE', '该馆没有这笔跨联盟通信的成功回执')
        }
        const payload = JSON.parse(entry.payload)
        return { ...payload.receipt, sequence: entry.sequence, eventDigest: entry.event_hash }
      }
      if (action === 'cross-status') {
        const transfer = this.getByRef(body.transferId, body.routeId)
        if (!transfer) {
          throw new Fault(404, 'CROSS_UNAVAILABLE', '跨联盟调书尚未在本接力站建立')
        }
        const route = this.requireRoute(transfer.routeId)
        return crossView(transfer, actor, route)
      }
      const rows = body.transferId
        ? sql.crossTransferActivity.all(actor.id, body.after,
          this.requireRef(body.transferId, body.routeId), body.limit + 1)
        : sql.crossActivity.all(actor.id, body.after, body.limit + 1)
      const events = rows.map(row => {
        const payload = JSON.parse(row.payload)
        return {
          ...payload.receipt,
          sequence: row.sequence,
          sender: payload.sender,
          occurredAt: payload.receipt.acceptedAt,
          crossId: payload.next.crossId,
          transferId: payload.next.transferId,
          routeId: payload.next.routeId,
          noticeState: payload.next.noticeState,
        }
      })
      return crossActivityPage(events, body, actor)
    })
  }

  requireRef(transferId, routeId) {
    const transfer = this.getByRef(transferId, routeId)
    if (!transfer) {
      throw new Fault(404, 'CROSS_UNAVAILABLE', '跨联盟调书尚未在本接力站建立')
    }
    return transfer.crossId
  }

  // 断网恢复：重放仍在队列中的密封通知。
  queuedNotices(limit = 32) {
    return this.sql.crossOutboxQueued.all('queued', limit).map(row => ({
      ...row,
      notice: JSON.parse(row.notice),
    }))
  }

  enqueueNotice(notice, crossId, nextHop, now) {
    const { sql } = this
    transaction(this.db, true, () => {
      if (!sql.crossOutboxGet.get(notice.noticeId)) {
        sql.insertCrossOutbox.run(notice.noticeId, crossId, nextHop, 'queued', 0, null,
          JSON.stringify(notice), now)
      }
    })
  }

  markNotice(noticeId, state, error, now) {
    this.sql.markCrossOutbox.run(state, error, now, noticeId)
  }

  logRelay(notice, position, now) {
    this.sql.insertRelayLog.run(notice.noticeId, notice.routeId, notice.routeRevision,
      notice.kind, position, now, notice.sealedDigest)
  }

  relayLog(routeId, limit = 50) {
    return this.sql.relayLog.all(routeId, limit)
  }

  check() {
    return transaction(this.db, false, () =>
      verifyCrossRegister(this.db, this.agreement.self.federation))
  }
}
