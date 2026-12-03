import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { ACTIONS, CROSS_ACTIONS } from '../federation/contract.js'
import { createKeyPair, createSealKeyPair, makeMember } from './provision.js'

function json(value) {
  return JSON.stringify(value, null, 2) + '\n'
}

async function exclusive(path, contents, mode = 0o600) {
  await writeFile(path, contents, { flag: 'wx', mode })
}

// 两个独立联盟各有同号馆号与调书号；目录互不引用对方，避免权限串台。
function federationConfig(name, now, members, inventory, channels) {
  const stations = Object.fromEntries(members.map(id => [id, createKeyPair()]))
  const relay = createKeyPair()
  const seal = createSealKeyPair()
  const directory = {
    audience: name,
    revision: 1,
    members: members.map(id => ({
      ...makeMember(id, stations[id], now),
      keys: [{
        ...makeMember(id, stations[id], now).keys[0],
        actions: [...ACTIONS, ...CROSS_ACTIONS],
      }],
    })),
    channels,
    inventory,
  }
  return { name, stations, relay, seal, directory }
}

export function interlinkBundle(now = Date.now(), basePort = 9100) {
  const alpha = federationConfig('alpha-federation', now,
    ['river-lib', 'garden-lib'],
    [
      { id: 'copy-shared', owner: 'river-lib', label: '甲联盟河馆样本' },
      { id: 'copy-local-a', owner: 'garden-lib', label: '甲联盟园馆本地样本' },
    ],
    [])
  const beta = federationConfig('beta-federation', now,
    ['river-lib', 'garden-lib', 'hill-lib'],
    [
      // 同一馆号 river-lib、同一书号 copy-shared 在乙联盟是另一条独立目录
      { id: 'copy-shared', owner: 'river-lib', label: '乙联盟河馆样本' },
      { id: 'copy-local-b', owner: 'hill-lib', label: '乙联盟山馆本地样本' },
    ],
    [])
  const gamma = federationConfig('gamma-federation', now, ['ferry-lib'], [], [])
  const federations = [alpha, beta, gamma]
  const endpoints = Object.fromEntries(federations.map((fed, index) =>
    [fed.name, 'http://127.0.0.1:' + (basePort + index)]))
  const relayKeyId = name => 'relay-' + name.split('-')[0]
  function hop(fed) {
    return {
      federation: fed.name,
      relayKeyId: relayKeyId(fed.name),
      relayPublicKey: fed.relay.publicKey,
      endpoint: endpoints[fed.name],
    }
  }
  function peer(fed) {
    return {
      federation: fed.name,
      relayKeyId: relayKeyId(fed.name),
      relayPublicKey: fed.relay.publicKey,
      sealPublicKey: fed.seal.publicKey,
      endpoint: endpoints[fed.name],
    }
  }
  const directRoute = {
    id: 'route-direct',
    revision: 1,
    state: 'active',
    origin: { federation: alpha.name, owner: 'river-lib', borrower: 'garden-lib' },
    destination: { federation: beta.name, borrower: 'garden-lib', returnHubs: ['hill-lib'] },
    path: [hop(alpha), hop(beta)],
  }
  const ferryRoute = {
    id: 'route-ferry',
    revision: 1,
    state: 'active',
    origin: { federation: alpha.name, owner: 'river-lib', borrower: 'garden-lib' },
    destination: { federation: beta.name, borrower: 'garden-lib', returnHubs: ['hill-lib'] },
    path: [hop(alpha), hop(gamma), hop(beta)],
  }
  const routes = [directRoute, ferryRoute]
  const agreements = {}
  for (const fed of federations) {
    const ownRoutes = routes.map(route => {
      const position = route.path.findIndex(item => item.federation === fed.name)
      if (position < 0) {
        return null
      }
      const isEndpoint = position === 0 || position === route.path.length - 1
      return isEndpoint ? structuredClone(route) : {
        id: route.id,
        revision: route.revision,
        state: route.state,
        transit: true,
        path: structuredClone(route.path),
      }
    }).filter(Boolean)
    agreements[fed.name] = {
      version: 1,
      self: {
        federation: fed.name,
        relayKeyId: relayKeyId(fed.name),
        sealPublicKey: fed.seal.publicKey,
        sealPrivateKey: fed.seal.pem.toString().trim(),
      },
      peers: federations.filter(other => other !== fed).map(peer),
      routes: ownRoutes,
    }
  }
  return { federations: { alpha, beta, gamma }, endpoints, agreements, routes, relayKeyId }
}

function stationSettings(bundle, fedName, sender) {
  const fed = bundle.federations[fedName]
  return {
    endpoint: bundle.endpoints[fed.name],
    audience: fed.name,
    sender,
    keyId: 'key-' + sender,
    relayKeyId: bundle.relayKeyId(fed.name),
    relayPublicKey: fed.relay.publicKey,
  }
}

async function writeDemo(output) {
  const base = resolve(output)
  await mkdir(base, { recursive: true, mode: 0o700 })
  const folder = await mkdtemp(base + sep + 'interlink-demo-')
  const bundle = interlinkBundle()
  try {
    for (const [short, fed] of Object.entries(bundle.federations)) {
      await exclusive(resolve(folder, short + '-directory.json'), json(fed.directory))
      await exclusive(resolve(folder, short + '-relay.pem'), fed.relay.pem)
      await exclusive(resolve(folder, short + '-agreement.json'), json(bundle.agreements[fed.name]))
      for (const [member, key] of Object.entries(fed.stations)) {
        await exclusive(resolve(folder, short + '-' + member + '.pem'), key.pem)
        await exclusive(resolve(folder, short + '-' + member + '.json'),
          json(stationSettings(bundle, short, member)))
      }
    }
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    throw error
  }
  return { folder: relative(process.cwd(), folder), federations: Object.keys(bundle.federations) }
}

async function main() {
  const { values } = parseArgs({ options: { output: { type: 'string' } } })
  if (!values.output) {
    throw new Error('interlink-demo 需要 --output 作为本地演练目录')
  }
  console.log(json(await writeDemo(values.output)).trimEnd())
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}

export { stationSettings }
