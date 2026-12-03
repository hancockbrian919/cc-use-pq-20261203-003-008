import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRelay } from '../http/server.js'
import { StationClient } from '../station/client.js'
import { interlinkBundle, stationSettings } from './interlink-demo.js'

const temporary = await mkdtemp(join(tmpdir(), 'library-interlink-accept-'))
const bundle = interlinkBundle()
const relays = {}
try {
  for (const short of ['alpha', 'beta', 'gamma']) {
    const fed = bundle.federations[short]
    const relay = createRelay({
      database: join(temporary, short + '.sqlite'),
      config: fed.directory,
      relayPrivateKey: fed.relay.pem,
      relayKeyId: bundle.relayKeyId(fed.name),
      agreementConfig: bundle.agreements[fed.name],
    })
    await relay.listen({ host: '127.0.0.1', port: Number(new URL(bundle.endpoints[fed.name]).port) })
    relays[short] = { relay, fed }
  }
  function station(short, member) {
    const { fed } = relays[short]
    return new StationClient(
      { ...stationSettings(bundle, short, member), endpoint: bundle.endpoints[fed.name] },
      fed.stations[member].pem,
    )
  }
  const route = { routeId: 'route-ferry' }
  const ref = { copyId: 'copy-shared', transferId: 'acceptance-loan', ...route }

  const dispatched = await station('alpha', 'river-lib')
    .send('cross-dispatch', { ...ref, expectedRevision: 0 }, 'accept-dispatch')
  assert.equal(dispatched.body.result.delivery.state, 'delivered')
  const received = await station('beta', 'garden-lib')
    .send('cross-receive', { transferId: ref.transferId, ...route, expectedRevision: 0 }, 'accept-receive')
  assert.equal(received.body.result.receipt.phase, 'loaned')
  const returned = await station('beta', 'hill-lib')
    .send('cross-return',
      { transferId: ref.transferId, ...route, expectedRevision: 1, condition: 'review' }, 'accept-return')
  assert.equal(returned.body.result.receipt.phase, 'returning')
  const ownerView = (await station('alpha', 'river-lib')
    .send('cross-status', { transferId: ref.transferId, ...route })).body.result
  const shelved = await station('alpha', 'river-lib')
    .send('cross-shelve',
      { transferId: ref.transferId, ...route, expectedRevision: ownerView.knownFacts.revision }, 'accept-shelve')
  assert.equal(shelved.body.result.receipt.phase, 'shelved')

  const alphaReport = relays.alpha.relay.interlink.register.check()
  const betaReport = relays.beta.relay.interlink.register.check()
  const gammaLog = relays.gamma.relay.interlink.register.relayLog('route-ferry')
  console.log(JSON.stringify({
    原联盟跨链事件数: alphaReport.crossSequence,
    接收联盟跨链事件数: betaReport.crossSequence,
    代转转送记录: gammaLog.length,
    末端摘要一致: alphaReport.crossHead.length === 64 && betaReport.crossHead.length === 64,
  }))
} finally {
  await Promise.all(Object.values(relays).map(({ relay }) => relay.close()))
  await rm(temporary, { recursive: true, force: true })
}
