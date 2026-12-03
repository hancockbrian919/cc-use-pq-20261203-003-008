import { Fault } from '../federation/contract.js'
import { crossParticipants } from './cross-custody.js'

function hidden() {
  return new Fault(404, 'CROSS_UNAVAILABLE', '馆站无法访问该跨联盟调书')
}

function routeMarkers(transfer, route) {
  const markers = {
    routeState: route.state,
    routeRevision: transfer.routeRevision,
    currentRouteRevision: route.revision,
    pathChanged: route.revision !== transfer.routeRevision,
  }
  if (route.revision !== transfer.routeRevision) {
    // 仅记录转送路径已经改道；旧代转方不得借此访问改道后的业务结果
    markers.rerouted = true
  }
  return markers
}

export function crossView(transfer, actor, route) {
  if (!crossParticipants(transfer).includes(actor.id)) {
    throw hidden()
  }
  const role = transfer.owner === actor.id ? 'owner'
    : transfer.borrower === actor.id ? 'borrower' : 'return-hub'
  const knownFacts = {
    phase: transfer.phase,
    revision: transfer.revision,
    holder: transfer.holder,
    condition: transfer.condition,
  }
  const pending = []
  if (transfer.noticeState === 'in-flight') {
    pending.push('远端确认尚在传递，暂不能据此安排下一步')
  }
  const result = {
    crossId: transfer.crossId,
    transferId: transfer.transferId,
    routeId: transfer.routeId,
    role,
    side: transfer.side,
    knownFacts,
    noticeState: transfer.noticeState,
    localCommitment: transfer.noticeState === 'in-flight'
      ? '本接力站已签发本地凭证，等待对端联盟承认' : transfer.noticeState,
    pending,
    ...routeMarkers(transfer, route),
  }
  if (role === 'owner' || role === 'borrower') {
    result.owner = transfer.owner
    result.borrower = transfer.borrower
    result.returnHubs = [...transfer.returnHubs]
    result.timeline = {
      offeredAt: transfer.offeredAt,
      receivedAt: transfer.receivedAt,
      returnedAt: transfer.returnedAt,
      shelvedAt: transfer.shelvedAt,
      remoteReceivedAt: transfer.remoteReceivedAt,
      remoteReturnedAt: transfer.remoteReturnedAt,
      remoteShelvedAt: transfer.remoteShelvedAt,
    }
  } else {
    // 代还馆只能看到完成归还所需的最少事实
    result.minimal = { copyId: transfer.copyId, phase: transfer.phase }
  }
  return result
}

export function crossEventView(event, actor) {
  return {
    sequence: event.sequence,
    crossId: event.crossId,
    transferId: event.transferId,
    routeId: event.routeId,
    action: event.action,
    revision: event.revision,
    phase: event.phase,
    occurredAt: event.occurredAt,
    condition: event.condition,
    noticeState: event.noticeState,
    sender: event.sender === actor.id ? 'self' : 'participant',
    policyRevision: event.policyRevision,
  }
}

export function crossActivityPage(rows, body, actor) {
  const events = rows.slice(0, body.limit).map(event => crossEventView(event, actor))
  return {
    events,
    nextAfter: events.at(-1)?.sequence ?? body.after,
    hasMore: rows.length > events.length,
  }
}
