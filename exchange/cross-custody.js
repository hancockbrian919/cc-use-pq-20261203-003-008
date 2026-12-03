import { Fault } from '../federation/contract.js'

function unavailable() {
  return new Fault(404, 'CROSS_UNAVAILABLE', '馆站无法访问该跨联盟调书')
}

function conflict(code, message, details) {
  throw new Fault(409, code, message, details)
}

export function crossParticipants(transfer) {
  const actors = [transfer.owner, transfer.borrower, ...(transfer.returnHubs ?? [])]
  return [...new Set(actors)].sort()
}

function expectRevision(transfer, expected) {
  if (transfer.revision !== expected) {
    conflict('REVISION_CONFLICT', '跨联盟调书已发生变化，请核对当前办理状态', { revision: transfer.revision })
  }
}

function advance(transfer, patch) {
  return { ...transfer, ...patch, revision: transfer.revision + 1 }
}

// 原联盟侧：只有本联盟登记的原馆能发起；对端的事实只能由对端通知驱动。
function originOperation(transfer, actor, envelope, route, now) {
  const { action, body } = envelope
  if (transfer.owner !== actor.id) {
    throw unavailable()
  }
  expectRevision(transfer, body.expectedRevision)
  if (transfer.routeId !== body.routeId) {
    conflict('ROUTE_CONFLICT', '消息引用的线路与该笔跨联盟调书不符')
  }
  switch (action) {
    case 'cross-dispatch': {
      if (transfer.phase !== 'proposed') {
        conflict('PHASE_CONFLICT', '该跨联盟调书已经发运', { phase: transfer.phase })
      }
      if (route.state !== 'active') {
        throw new Fault(403, 'ROUTE_SUSPENDED', '约定线路已停用，不能新发运')
      }
      if (route.origin.owner !== actor.id || route.origin.borrower !== transfer.borrower) {
        throw new Fault(403, 'ROUTE_UNAUTHORIZED', '线路未授权该馆发起此跨联盟调书')
      }
      return advance(transfer, { phase: 'offered', offeredAt: now, noticeState: 'in-flight' })
    }
    case 'cross-shelve': {
      if (transfer.phase !== 'returning') {
        conflict('PHASE_CONFLICT', '只有对方已实际还回的复本可以入库', { phase: transfer.phase })
      }
      const complete = advance(transfer, { phase: 'shelved', shelvedAt: now })
      return { transfer: complete, clear: true }
    }
    default:
      throw new Fault(403, 'ACTION_RESTRICTED', '原联盟侧不接受该跨联盟操作')
  }
}

// 接收联盟侧：指定借阅馆与获准代还馆在自己的接力站确认；原联盟无法在此代签。
function destinationOperation(transfer, actor, envelope, route, now) {
  const { action, body } = envelope
  expectRevision(transfer, body.expectedRevision)
  if (transfer.routeId !== body.routeId) {
    conflict('ROUTE_CONFLICT', '消息引用的线路与该笔跨联盟调书不符')
  }
  const isBorrower = transfer.borrower === actor.id
  const isHub = (transfer.returnHubs ?? []).includes(actor.id)
  if (!isBorrower && !isHub) {
    throw unavailable()
  }
  switch (action) {
    case 'cross-receive': {
      if (!isBorrower) {
        throw unavailable()
      }
      if (transfer.phase !== 'offered') {
        conflict('PHASE_CONFLICT', '只有待签收的跨联盟调书可以接管', { phase: transfer.phase })
      }
      return advance(transfer, { phase: 'loaned', holder: actor.id, receivedAt: now, noticeState: 'in-flight' })
    }
    case 'cross-return': {
      if (transfer.phase !== 'loaned') {
        conflict('PHASE_CONFLICT', '只有借阅中的跨联盟调书可以归还', { phase: transfer.phase })
      }
      return advance(transfer, {
        phase: 'returning',
        holder: actor.id,
        returnHub: actor.id,
        returnedAt: now,
        condition: body.condition ?? 'intact',
        noticeState: 'in-flight',
      })
    }
    default:
      throw new Fault(403, 'ACTION_RESTRICTED', '接收联盟侧不接受该跨联盟操作')
  }
}

export function applyCrossOperation(transfer, actor, envelope, side, route, now) {
  if (side === 'origin') {
    return originOperation(transfer, actor, envelope, route, now)
  }
  return destinationOperation(transfer, actor, envelope, route, now)
}

// 对端密封通知解开后，仅在对应侧推进“远端事实”。
export function applyRemoteNotice(transfer, kind, facts, now) {
  switch (kind) {
    case 'receive-ack': {
      if (transfer.side !== 'origin' || transfer.phase !== 'offered') {
        conflict('NOTICE_PHASE', '签收通知与本侧当前阶段不符', { phase: transfer.phase })
      }
      return advance(transfer, {
        phase: 'loaned',
        holder: facts.borrower,
        remoteReceivedAt: facts.receivedAt,
        noticeState: 'confirmed',
      })
    }
    case 'return': {
      if (transfer.side !== 'origin' || transfer.phase !== 'loaned') {
        conflict('NOTICE_PHASE', '归还通知与本侧当前阶段不符', { phase: transfer.phase })
      }
      return advance(transfer, {
        phase: 'returning',
        holder: facts.returnHub,
        returnHub: facts.returnHub,
        remoteReturnedAt: facts.returnedAt,
        condition: facts.condition,
        noticeState: 'confirmed',
      })
    }
    case 'shelve-ack': {
      if (transfer.side !== 'destination' || transfer.phase !== 'returning') {
        conflict('NOTICE_PHASE', '入库确认与本侧当前阶段不符', { phase: transfer.phase })
      }
      return advance(transfer, { phase: 'shelved', remoteShelvedAt: facts.shelvedAt, noticeState: 'confirmed' })
    }
    default:
      throw new Fault(400, 'NOTICE_KIND', '该侧无法处理此通知类型')
  }
}

export function initialCrossTransfer(side, fields, now) {
  return {
    side,
    crossId: fields.crossId,
    transferId: fields.transferId,
    routeId: fields.routeId,
    routeRevision: fields.routeRevision,
    owner: fields.owner,
    borrower: fields.borrower,
    returnHubs: fields.returnHubs ?? [],
    copyId: fields.copyId,
    label: fields.label,
    originFederation: fields.originFederation,
    destinationFederation: fields.destinationFederation,
    revision: 0,
    phase: side === 'origin' ? 'proposed' : 'offered',
    holder: side === 'origin' ? fields.owner : null,
    returnHub: null,
    condition: null,
    offeredAt: side === 'origin' ? null : now,
    receivedAt: null,
    returnedAt: null,
    shelvedAt: null,
    remoteReceivedAt: null,
    remoteReturnedAt: null,
    remoteShelvedAt: null,
    noticeState: 'idle',
  }
}

export function crossReceipt(transfer, envelope, now, policyRevision) {
  return {
    action: envelope.action,
    crossId: transfer.crossId,
    transferId: transfer.transferId,
    routeId: transfer.routeId,
    copyId: transfer.copyId,
    revision: transfer.revision,
    phase: transfer.phase,
    holder: transfer.holder,
    condition: transfer.condition,
    noticeState: transfer.noticeState,
    acceptedAt: now,
    policyRevision,
  }
}
