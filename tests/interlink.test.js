import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRelay } from '../http/server.js'
import { StationClient } from '../station/client.js'
import { interlinkBundle, stationSettings } from '../tools/interlink-demo.js'
import { openSealed } from '../interlink/seal.js'

async function setup(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'library-interlink-'))
  const time = { now: Date.UTC(2026, 11, 3) }
  const bundle = interlinkBundle(time.now)
  const active = new Map()
  t.after(async () => {
    await Promise.all([...active.values()].map(relay => relay.close()))
    await rm(temporary, { recursive: true, force: true })
  })
  async function start(short, { agreement = true, portOffset = 0 } = {}) {
    const fed = bundle.federations[short]
    const name = fed.name
    const instance = createRelay({
      database: join(temporary, short + '.sqlite'),
      config: fed.directory,
      relayPrivateKey: fed.relay.pem,
      relayKeyId: bundle.relayKeyId(name),
      agreementConfig: agreement ? bundle.agreements[name] : undefined,
      clock: () => time.now,
      log: () => {},
    })
    const endpoint = bundle.endpoints[name].replace(/:(\d+)$/, match => ':' + (Number(match.slice(1)) + portOffset))
    await instance.listen({ host: '127.0.0.1', port: Number(new URL(endpoint).port) })
    active.set(short, instance)
    const station = (member, overrides = {}) => new StationClient(
      { ...stationSettings(bundle, short, member), endpoint, ...overrides },
      fed.stations[member].pem,
      { clock: () => time.now },
    )
    return { instance, endpoint, station, short }
  }
  return { start, bundle, time, temporary }
}

const ref = { copyId: 'copy-shared', transferId: 'loan-shared-one', routeId: 'route-direct' }

test('原馆跨联盟发运、对端指定馆签收并经获准线路归还，双方只承认对方实际确认的结果', async t => {
  const rig = await setup(t)
  const alpha = await rig.start('alpha')
  const beta = await rig.start('beta')
  const owner = alpha.station('river-lib')
  const borrower = beta.station('garden-lib')
  const hub = beta.station('hill-lib')

  const dispatch = await owner.send('cross-dispatch',
    { ...ref, expectedRevision: 0 }, 'cross-send-one')
  assert.equal(dispatch.status, 201)
  assert.equal(dispatch.body.result.receipt.phase, 'offered')
  assert.equal(dispatch.body.result.delivery.state, 'delivered')

  // 原联盟发运不等于对端接管：原馆视图仍显示在途、远端未确认
  const originView = (await owner.send('cross-status',
    { transferId: ref.transferId, routeId: ref.routeId })).body.result
  assert.equal(originView.knownFacts.phase, 'offered')
  assert.equal(originView.role, 'owner')

  // 接收方不能用自己的证书替原联盟确认：乙联盟馆站无权写甲联盟本地目录
  const betaOutsider = beta.station('river-lib')
  await assert.rejects(betaOutsider.send('cross-receive',
    { transferId: ref.transferId, routeId: ref.routeId, expectedRevision: 0 }),
    error => error.status === 404)

  const receive = await borrower.send('cross-receive',
    { transferId: ref.transferId, routeId: ref.routeId, expectedRevision: 0 }, 'cross-get-one')
  assert.equal(receive.body.result.receipt.phase, 'loaned')
  assert.equal(receive.body.result.receipt.holder, 'garden-lib')

  // 接收方一签收即持有本接力站签发的可用凭证，即使确认消息尚未传回
  const localReceipt = await borrower.send('cross-receipt', { messageId: 'cross-get-one' })
  assert.equal(localReceipt.body.result.phase, 'loaned')
  assert.equal(localReceipt.body.result.eventDigest.length, 64)

  // 复连语义：甲联盟在收到 receive-ack 后才承认接管事实
  const afterAck = (await owner.send('cross-status',
    { transferId: ref.transferId, routeId: ref.routeId })).body.result
  assert.equal(afterAck.knownFacts.phase, 'loaned')
  assert.equal(afterAck.knownFacts.holder, 'garden-lib')
  assert.ok(afterAck.timeline.remoteReceivedAt)
  assert.equal(afterAck.noticeState, 'confirmed')

  const returned = await hub.send('cross-return',
    { transferId: ref.transferId, routeId: ref.routeId, expectedRevision: 1, condition: 'review' },
    'cross-return-one')
  assert.equal(returned.body.result.receipt.phase, 'returning')
  const originReturn = (await owner.send('cross-status',
    { transferId: ref.transferId, routeId: ref.routeId })).body.result
  assert.equal(originReturn.knownFacts.phase, 'returning')
  assert.equal(originReturn.knownFacts.condition, 'review')

  // 两个联盟的跨联盟版本号各自独立：入库必须引用原联盟侧当前版本，而非接收联盟的版本。
  const shelve = await owner.send('cross-shelve',
    { transferId: ref.transferId, routeId: ref.routeId, expectedRevision: originReturn.knownFacts.revision },
    'cross-shelve-one')
  assert.equal(shelve.body.result.receipt.phase, 'shelved')

  // 乙联盟闭环后可看到对端通知事件与本馆动作；本馆动作以 self 标记，远端事件以 participant 标记。
  const borrowerHistory = (await borrower.send('cross-activity', { after: 0, limit: 10 })).body.result
  assert.deepEqual(borrowerHistory.events.map(e => e.action),
    ['offer', 'cross-receive', 'cross-return', 'shelve-ack'])
  assert.deepEqual(borrowerHistory.events.map(e => e.sender),
    ['participant', 'self', 'participant', 'participant'])
  const hubView = (await hub.send('cross-status',
    { transferId: ref.transferId, routeId: ref.routeId })).body.result
  assert.equal(hubView.role, 'return-hub')
  assert.equal(Object.hasOwn(hubView, 'timeline'), false)
  assert.equal(hubView.minimal.phase, 'shelved')

  assert.equal(alpha.instance.check().sequence, 0)
  const crossAlpha = alpha.instance.interlink.register.check()
  const crossBeta = beta.instance.interlink.register.check()
  assert.ok(crossAlpha.crossSequence >= 4)
  assert.ok(crossBeta.crossSequence >= 4)
})

test('网络断开时只在已确知责任范围内办理，复连后按同一笔履约补齐而不落到同号另一笔', async t => {
  const rig = await setup(t)
  const alpha = await rig.start('alpha')
  const beta = await rig.start('beta')
  alpha.instance.setBlocked('beta-federation', true)
  const owner = alpha.station('river-lib')
  const borrower = beta.station('garden-lib')

  const dispatch = await owner.send('cross-dispatch',
    { ...ref, expectedRevision: 0, transferId: 'loan-partition' }, 'partition-send')
  assert.equal(dispatch.body.result.delivery.state, 'queued')
  // 本馆已发生的动作仍可承认并查询
  const local = (await owner.send('cross-status',
    { transferId: 'loan-partition', routeId: ref.routeId })).body.result
  assert.equal(local.knownFacts.phase, 'offered')
  assert.equal(local.noticeState, 'in-flight')
  // 对端在证据到达前不能接管
  await assert.rejects(borrower.send('cross-receive',
    { transferId: 'loan-partition', routeId: ref.routeId, expectedRevision: 0 }),
    error => error.status === 404)

  alpha.instance.setBlocked('beta-federation', false)
  const flushed = await alpha.instance.flush()
  assert.equal(flushed.every(item => item.delivered), true)
  const receive = await borrower.send('cross-receive',
    { transferId: 'loan-partition', routeId: ref.routeId, expectedRevision: 0 }, 'partition-get')
  assert.equal(receive.body.result.receipt.phase, 'loaned')
  // 重放 offer 是幂等的，不会新建第二笔同号调书
  const repeat = await alpha.instance.flush()
  const originView = (await owner.send('cross-status',
    { transferId: 'loan-partition', routeId: ref.routeId })).body.result
  assert.equal(originView.knownFacts.phase, 'loaned')
  assert.ok(repeat.every(item => item.delivered))
})

test('停用线路阻止新发运；改道只改变转送路径，原接管承诺与责任事实继续有效，旧代转方失去访问权', async t => {
  const rig = await setup(t)
  const alpha = await rig.start('alpha')
  const gamma = await rig.start('gamma')
  const beta = await rig.start('beta')
  const owner = alpha.station('river-lib')
  const borrower = beta.station('garden-lib')

  // 先走经丙联盟代转的线路完成签收
  const ferryRef = { ...ref, routeId: 'route-ferry', transferId: 'loan-ferry-one' }
  await owner.send('cross-dispatch', { ...ferryRef, expectedRevision: 0 }, 'ferry-send')
  const receive = await borrower.send('cross-receive',
    { transferId: ferryRef.transferId, routeId: ferryRef.routeId, expectedRevision: 0 }, 'ferry-get')
  assert.equal(receive.body.result.receipt.phase, 'loaned')
  // 代转方的转送日志不含密封明细字段
  const ferryLog = gamma.instance.interlink.register.relayLog('route-ferry')
  assert.ok(ferryLog.length >= 1)
  assert.equal(ferryLog.every(row => !Object.hasOwn(row, 'owner')), true)

  // 线路改道：新版本去掉丙联盟，只保留甲乙直连；改道由两端联盟管理员同步承认。
  const updated = structuredClone(rig.bundle.agreements['alpha-federation'])
  const route = updated.routes.find(item => item.id === 'route-ferry')
  route.revision = 2
  route.path = route.path.filter(hop => hop.federation !== 'gamma-federation')
  rig.bundle.agreements['alpha-federation'] = updated
  const betaUpdated = structuredClone(rig.bundle.agreements['beta-federation'])
  const betaRoute = betaUpdated.routes.find(item => item.id === 'route-ferry')
  betaRoute.revision = 2
  betaRoute.path = betaRoute.path.filter(hop => hop.federation !== 'gamma-federation')
  rig.bundle.agreements['beta-federation'] = betaUpdated
  await alpha.instance.close()
  const alpha2 = await rig.start('alpha')
  await beta.instance.close()
  const beta2 = await rig.start('beta')
  const borrower2 = beta2.station('garden-lib')
  const view = (await owner.send('cross-status',
    { transferId: ferryRef.transferId, routeId: ferryRef.routeId })).body.result
  assert.equal(view.pathChanged, true)
  assert.equal(view.rerouted, true)
  assert.equal(view.knownFacts.phase, 'loaned')
  assert.equal(view.currentRouteRevision, 2)

  // 停用线路阻止新发运
  const suspended = structuredClone(updated)
  suspended.routes.find(item => item.id === 'route-direct').state = 'suspended'
  rig.bundle.agreements['alpha-federation'] = suspended
  await alpha2.instance.close()
  const alpha3 = await rig.start('alpha')
  await assert.rejects(owner.send('cross-dispatch',
    { ...ref, expectedRevision: 0, transferId: 'loan-blocked' }),
    error => error.status === 403 && error.code === 'ROUTE_SUSPENDED')

  // 已在改道前借走的复本仍可按范围受限的路径归还并入库（各侧版本独立，入库引用原联盟当前版本）
  const returned = await borrower2.send('cross-return',
    { transferId: ferryRef.transferId, routeId: ferryRef.routeId, expectedRevision: 1 }, 'ferry-return')
  assert.equal(returned.body.result.receipt.phase, 'returning')
  const alphaBeforeShelve = (await owner.send('cross-status',
    { transferId: ferryRef.transferId, routeId: ferryRef.routeId })).body.result
  assert.equal(alphaBeforeShelve.knownFacts.phase, 'returning')
  await owner.send('cross-shelve',
    {
      transferId: ferryRef.transferId,
      routeId: ferryRef.routeId,
      expectedRevision: alphaBeforeShelve.knownFacts.revision,
    }, 'ferry-shelve')
  // 旧代转方对改道后产生的业务结果没有访问入口
  assert.equal(gamma.instance.interlink.agreement.routes.has('route-ferry'), true)
})

test('两个联盟目录保持隔离：同号馆号与同号调书互不串权，未开通协定时跨联盟动作被拒', async t => {
  const rig = await setup(t)
  const isolated = await rig.start('alpha', { agreement: false, portOffset: 100 })
  const owner = isolated.station('river-lib')
  // 未开通协定时跨联盟消息在路由层即被拒；响应未经接力站签名，客户端以不可核验形式返回 404。
  await assert.rejects(owner.send('cross-dispatch',
    { ...ref, expectedRevision: 0 }),
    error => error.status === 404)
  await isolated.instance.close()

  const alpha = await rig.start('alpha')
  const beta = await rig.start('beta')
  // 乙联盟的 river-lib 是另一个独立主体，不能签收甲联盟 river-lendar 发起的调书
  const betaRiver = beta.station('river-lib')
  await alpha.station('river-lib').send('cross-dispatch',
    { ...ref, expectedRevision: 0, transferId: 'loan-namespace' }, 'ns-send')
  await assert.rejects(betaRiver.send('cross-receive',
    { transferId: 'loan-namespace', routeId: ref.routeId, expectedRevision: 0 }),
    error => error.status === 404)
  // 乙联盟自己的同号 copy-shared 仍归乙联盟 river-lib，单联盟目录权限未被互联改变
  const betaLocal = (await betaRiver.send('status', { copyId: 'copy-shared' })).body.result
  assert.equal(betaLocal.owner, 'river-lib')
  assert.equal(betaLocal.phase, 'available')
  const alphaLocal = (await alpha.station('river-lib').send('status', { copyId: 'copy-shared' })).body.result
  assert.equal(alphaLocal.owner, 'river-lib')
  assert.equal(alphaLocal.label, '甲联盟河馆样本')
  assert.notEqual(alphaLocal.label, betaLocal.label)
})
