import { hash } from '../federation/wire.js'
import { canonical } from '../federation/wire.js'
import { crossParticipants } from '../exchange/cross-custody.js'

function crossGenesis(federation) {
  return hash('library-custody-cross-origin-v1', federation)
}

function crossEventHash(federation, sequence, previousHash, payload) {
  return hash('library-custody-cross-event-v1', { federation, sequence, previousHash, payload })
}

function check(test, message) {
  if (!test) {
    throw new Error('跨联盟台账校验失败：' + message)
  }
}

export function verifyCrossRegister(db, federation) {
  const physical = db.prepare('PRAGMA quick_check').all()
  check(physical.length === 1 && physical[0].quick_check === 'ok', '数据库存储检查异常')
  check(!db.prepare('PRAGMA foreign_key_check').get(), '存在无关联的记录')
  const identity = db.prepare('SELECT * FROM cross_identity WHERE singleton = 1').get()
  check(identity && identity.self_federation === federation, '跨联盟台账归属不匹配')
  const states = new Map()
  let sequence = 0
  let head = crossGenesis(federation)
  const access = db.prepare('SELECT member FROM cross_access WHERE sequence = ? ORDER BY member')
  for (const row of db.prepare('SELECT * FROM cross_events ORDER BY sequence').iterate()) {
    sequence++
    const payload = JSON.parse(row.payload)
    const { next, participants, sender, kind } = payload
    check(row.sequence === sequence && row.previous_hash === head, '跨联盟事件顺序或前序摘要不一致')
    const expected = crossEventHash(federation, sequence, head, JSON.parse(row.payload))
    check(row.event_hash === expected, '跨联盟事件摘要不一致')
    head = expected
    check(row.cross_id === next.crossId && row.revision === next.revision, '跨联盟事件与调书版本不一致')
    check(row.sender === sender && row.kind === kind, '跨联盟事件来源记录不一致')
    check(canonical(participants) === canonical(crossParticipants(next)), '跨联盟参与范围不一致')
    check(canonical(access.all(sequence).map(entry => entry.member)) === canonical(participants),
      '跨联盟访问范围不一致')
    const previous = states.get(next.crossId)
    if (previous) {
      check(next.revision === previous.revision + 1, '跨联盟调书版本不连续')
    } else {
      // 接收侧以 offer 建立调书（版本 0）；原侧首事件即跨联盟发运（版本 1）。
      const initialRevision = next.side === 'destination' ? 0 : 1
      check(next.revision === initialRevision, '跨联盟调书初始版本与所属侧不符')
    }
    states.set(next.crossId, next)
  }
  for (const row of db.prepare('SELECT * FROM cross_transfers').iterate()) {
    const final = states.get(row.cross_id)
    check(final && canonical(JSON.parse(row.state)) === canonical(final), '跨联盟材料化状态与事件不一致')
    check(row.revision === final.revision, '跨联盟调书版本投影不一致')
  }
  return { crossSequence: sequence, crossHead: head, crossTransfers: states.size }
}
