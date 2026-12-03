import { Fault } from '../federation/contract.js'
import { hash } from '../federation/wire.js'
import { policySnapshot, routeRole } from './agreement.js'
import { finalizeNotice, readNotice, signHop } from './notice.js'
import { openSealed, sealPayload, sealedDigest } from './seal.js'
import { deliverNotice, verifyPathSignatures } from './transport.js'

export class Interlink {
  constructor({ agreement, relay, crossRegister, clock = Date.now, log = () => {} }) {
    this.agreement = agreement
    this.relay = relay
    this.register = crossRegister
    this.clock = clock
    this.log = log
    this.blocked = new Set()
    this.closed = false
  }

  close() {
    this.closed = true
  }

  setBlocked(federation, blocked) {
    if (blocked) {
      this.blocked.add(federation)
    } else {
      this.blocked.delete(federation)
    }
  }

  nextNoticeId(kind, crossId, sequence, routeId) {
    // 编号需满足 2–48 字符的标识约束，并对同一事实保持确定、可去重；
    // 加入线路标识，避免同一调书在不同线路上的通知互相顶掉。
    return 'notice-' + hash('library-custody-notice-id-v1', { kind, crossId, sequence, routeId }).slice(0, 40)
  }

  buildFacts(kind, transfer, extra = {}) {
    return {
      kind,
      crossId: transfer.crossId,
      transferId: transfer.transferId,
      routeId: transfer.routeId,
      owner: transfer.owner,
      borrower: transfer.borrower,
      returnHubs: transfer.returnHubs,
      copyId: transfer.copyId,
      label: transfer.label,
      ...extra,
    }
  }

  routeFor(routeId) {
    const route = this.agreement.routes.get(routeId)
    if (!route) {
      throw new Fault(403, 'ROUTE_UNKNOWN', '链路协定不包含该线路')
    }
    return route
  }

  // 本联盟侧发生写操作后，生成并排队发往下一跳的密封通知。
  publish(kind, transfer, route, sequence) {
    const now = this.clock()
    const role = routeRole(route, this.agreement)
    const facts = this.buildFacts(kind, transfer, kind === 'offer'
      ? { offeredAt: now }
      : kind === 'receive-ack'
        ? { receivedAt: transfer.receivedAt, borrower: transfer.borrower }
        : kind === 'return'
          ? { returnedAt: transfer.returnedAt, returnHub: transfer.returnHub, condition: transfer.condition }
          : { shelvedAt: transfer.shelvedAt })
    const destination = role === 'origin'
      ? this.agreement.peers.get(route.destination.federation)
      : this.agreement.peers.get(route.origin.federation)
    const sealed = sealPayload(facts, destination.sealKey)
    const path = route.path.map(hop => ({
      federation: hop.federation,
      relayKeyId: hop.relayKeyId,
      signature: '',
    }))
    // 去程沿路径索引递增（原联盟→接收联盟），回程递减。
    const direction = role === 'origin' ? 1 : -1
    const fields = {
      version: 1,
      noticeId: this.nextNoticeId(kind, transfer.crossId, sequence, route.id),
      routeId: route.id,
      routeRevision: route.revision,
      kind,
      originFederation: route.origin.federation,
      destinationFederation: route.destination.federation,
      direction,
      sealedDigest: sealedDigest(sealed),
      sealed,
      createdAt: now,
      path,
      position: route.position,
    }
    const notice = finalizeNotice(fields, route.position, this.relay.privateKey)
    readNotice(notice)
    const nextHop = route.position + direction
    this.register.enqueueNotice(notice, transfer.crossId, nextHop, now)
    return this.attemptDelivery(notice, route, nextHop)
  }

  // 立即尝试投递；网络断开或对端不可达时保留在跨联盟待发表，复连后由 flush 重放。
  async attemptDelivery(notice, route, nextHop) {
    const now = this.clock()
    const hop = route.path[nextHop]
    if (this.closed) {
      return { notice, queued: true, reason: 'CLOSING' }
    }
    if (this.blocked.has(hop.federation)) {
      return { notice, queued: true, reason: 'PARTITION' }
    }
    try {
      const reply = await deliverNotice(route, notice, nextHop)
      if (this.closed) {
        return { notice, queued: true, reason: 'CLOSING' }
      }
      if (reply.status >= 400 && reply.status !== 409) {
        this.register.markNotice(notice.noticeId, 'queued', reply.body?.error?.code ?? 'UPSTREAM', now)
        return { notice, queued: true, reason: reply.body?.error?.code }
      }
      this.register.markNotice(notice.noticeId, 'delivered', null, now)
      return { notice, delivered: true, status: reply.status, reply: reply.body }
    } catch (error) {
      if (this.closed) {
        return { notice, queued: true, reason: 'CLOSING' }
      }
      this.register.markNotice(notice.noticeId, 'queued', error.code ?? error.message, now)
      this.log({ kind: '跨联盟通知排队', noticeId: notice.noticeId, reason: error.code ?? error.message })
      return { notice, queued: true, reason: error.code }
    }
  }

  // 处理到达 /v1/interlink 的接力站间通知。
  async handleIncoming(raw) {
    const notice = readNotice(raw)
    const now = this.clock()
    const route = this.routeFor(notice.routeId)
    if (notice.routeRevision > route.revision) {
      throw new Fault(409, 'ROUTE_REVISION', '通知使用了本协定尚未承认的线路版本')
    }
    if (notice.routeRevision < route.revision) {
      // 旧代转方凭先前资格接触改道后的业务结果时，在路径核验前即被拒绝
      throw new Fault(409, 'ROUTE_SUPERSEDED', '该线路版本已被改道后的协定取代')
    }
    const position = route.position
    // 入站时 notice.position 是来源跳索引；来源跳沿通知方向推进一跳即到达本站。
    if (notice.position + notice.direction !== position) {
      throw new Fault(409, 'NOTICE_POSITION', '通知的转送位置与线路不符')
    }
    verifyPathSignatures(notice, route, this.agreement)
    const existing = this.register.sql.crossNotice.get(notice.noticeId)
    if (existing) {
      return { repeated: true, sequence: existing.sequence }
    }
    if (route.transit) {
      // 代转方：只能核验转送权，不打开密封业务明细，也不能替接收方签收
      this.register.logRelay(notice, position, now)
      const nextPosition = position + notice.direction
      if (nextPosition < 0 || nextPosition >= route.path.length) {
        throw new Fault(409, 'NOTICE_POSITION', '代转位置异常')
      }
      const forwarded = {
        ...notice,
        // position 始终表示最近已处理（来源）跳；下一跳据此校验来源跳 + 方向 = 本站。
        position,
        path: notice.path.map((hop, index) => index === position
          ? { ...hop, signature: signHop(notice, hop, this.relay.privateKey) }
          : hop),
      }
      readNotice(forwarded)
      this.register.enqueueNotice(forwarded, notice.noticeId, nextPosition, now)
      const outcome = await this.attemptDelivery(forwarded, route, nextPosition)
      return { transit: true, ...(outcome.queued ? { queued: true, reason: outcome.reason }
        : { forwarded: true, status: outcome.status }) }
    }
    // 端点：打开只密封给本接力站的业务明细
    const facts = openSealed(notice.sealed, this.agreement.self.sealPrivateKey)
    if (facts.kind !== notice.kind || facts.crossId !== this.expectedCrossId(notice, facts)
      || sealedDigest(notice.sealed) !== notice.sealedDigest) {
      throw new Fault(400, 'SEAL_MISMATCH', '密封业务明细与通知路由信息不符')
    }
    const outcome = this.register.ingestNotice(notice.kind, facts, notice, route, now)
    this.register.logRelay(notice, position, now)
    return { accepted: true, ...outcome }
  }

  expectedCrossId(notice, facts) {
    return notice.originFederation === this.agreement.self.federation
      ? this.agreement.self.federation + '/' + facts.transferId
      : notice.originFederation + '/' + facts.transferId
  }

  // 复连后重放排队通知。
  async flush() {
    const results = []
    for (const item of this.register.queuedNotices()) {
      const route = this.routeFor(item.notice.routeId)
      const hop = route.path[item.next_hop]
      if (this.blocked.has(hop.federation)) {
        continue
      }
      const outcome = await this.attemptDelivery(item.notice, route, item.next_hop)
      results.push({
        noticeId: item.notice_id,
        ...(outcome.queued ? { queued: true, reason: outcome.reason } : { delivered: true }),
      })
    }
    return results
  }

  policySnapshot(routeId) {
    return policySnapshot(this.routeFor(routeId))
  }
}
