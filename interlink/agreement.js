import { createPrivateKey, createPublicKey } from 'node:crypto'
import {
  Fault, enumeration, identifier, integer, list, shape, text, unique,
} from '../federation/contract.js'

const ROUTE_STATES = ['active', 'suspended']

function endpoint(value, field) {
  const url = new URL(text(value, field, 512))
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Fault(400, 'INVALID_INPUT', field + ' 应为接力站服务源地址')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Fault(400, 'INVALID_INPUT', field + ' 的跨联盟地址需要 HTTPS')
  }
  return url.origin
}

function ed25519Public(value, field) {
  let key
  try {
    key = createPublicKey({ key: Buffer.from(text(value, field, 120), 'base64url'), format: 'der', type: 'spki' })
  } catch {
    throw new Fault(400, 'INVALID_INPUT', field + ' 无法读取 Ed25519 公钥')
  }
  if (key.asymmetricKeyType !== 'ed25519'
      || key.export({ type: 'spki', format: 'der' }).toString('base64url') !== value) {
    throw new Fault(400, 'INVALID_INPUT', field + ' 需要规范的 Ed25519 SPKI 公钥')
  }
  return key
}

function x25519Public(value, field) {
  let key
  try {
    key = createPublicKey({ key: Buffer.from(text(value, field, 120), 'base64url'), format: 'der', type: 'spki' })
  } catch {
    throw new Fault(400, 'INVALID_INPUT', field + ' 无法读取 X25519 公钥')
  }
  if (key.asymmetricKeyType !== 'x25519'
      || key.export({ type: 'spki', format: 'der' }).toString('base64url') !== value) {
    throw new Fault(400, 'INVALID_INPUT', field + ' 需要规范的 X25519 SPKI 公钥')
  }
  return key
}

function pemText(value, field) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 8192
      || value !== value.trim() || !/^-----BEGIN [A-Z ]+-----\n[\s\S]*\n-----END [A-Z ]+-----$/.test(value)
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new Fault(400, 'INVALID_INPUT', field + ' 应为规范 PEM 文本')
  }
  return value
}

function readPeer(value) {
  shape(value, 'peer', ['federation', 'relayKeyId', 'relayPublicKey', 'sealPublicKey', 'endpoint'])
  const federation = identifier(value.federation, 'peer.federation')
  const relayKeyId = identifier(value.relayKeyId, 'peer.relayKeyId')
  return Object.freeze({
    federation,
    relayKeyId,
    relayKey: ed25519Public(value.relayPublicKey, 'peer.relayPublicKey'),
    relayPublicKey: value.relayPublicKey,
    sealKey: x25519Public(value.sealPublicKey, 'peer.sealPublicKey'),
    sealPublicKey: value.sealPublicKey,
    endpoint: endpoint(value.endpoint, 'peer.endpoint'),
  })
}

function readHop(value) {
  shape(value, 'pathHop', ['federation', 'relayKeyId', 'relayPublicKey', 'endpoint'])
  const hop = {
    federation: identifier(value.federation, 'path.federation'),
    relayKeyId: identifier(value.relayKeyId, 'path.relayKeyId'),
    relayPublicKey: text(value.relayPublicKey, 'path.relayPublicKey', 120),
    endpoint: endpoint(value.endpoint, 'path.endpoint'),
  }
  ed25519Public(hop.relayPublicKey, 'path.relayPublicKey')
  return Object.freeze(hop)
}

function readFullRoute(value) {
  shape(value, 'route', ['id', 'revision', 'state', 'origin', 'destination', 'path'])
  const id = identifier(value.id, 'route.id')
  const revision = integer(value.revision, 'route.revision', 1)
  const state = enumeration(value.state, 'route.state', ROUTE_STATES)
  shape(value.origin, 'route.origin', ['federation', 'owner', 'borrower'])
  shape(value.destination, 'route.destination', ['federation', 'borrower', 'returnHubs'])
  const origin = {
    federation: identifier(value.origin.federation, 'route.origin.federation'),
    owner: identifier(value.origin.owner, 'route.origin.owner'),
    borrower: identifier(value.origin.borrower, 'route.origin.borrower'),
  }
  const returnHubs = unique(list(value.destination.returnHubs, 'route.destination.returnHubs', 16)
    .map(hub => identifier(hub, 'route.destination.returnHubs')), 'route.destination.returnHubs')
  const destination = {
    federation: identifier(value.destination.federation, 'route.destination.federation'),
    borrower: identifier(value.destination.borrower, 'route.destination.borrower'),
    returnHubs: Object.freeze([...returnHubs].sort()),
  }
  if (origin.federation === destination.federation) {
    throw new Fault(400, 'INVALID_INPUT', '跨联盟线路应连接两个不同联盟')
  }
  const path = readPath(value.path)
  if (path[0].federation !== origin.federation || path.at(-1).federation !== destination.federation) {
    throw new Fault(400, 'INVALID_INPUT', '线路接力路径应从原联盟出发并在接收联盟结束')
  }
  return Object.freeze({ id, revision, state, transit: false, origin, destination, path })
}

function readTransitRoute(value) {
  shape(value, 'route', ['id', 'revision', 'state', 'transit', 'path'])
  if (value.transit !== true) {
    throw new Fault(400, 'INVALID_INPUT', '代转视图需要显式 transit 标记')
  }
  for (const forbidden of ['origin', 'destination']) {
    if (Object.hasOwn(value, forbidden)) {
      throw new Fault(400, 'INVALID_INPUT', '代转视图不得包含借阅馆站与保管细节')
    }
  }
  const path = readPath(value.path)
  if (path.length < 3) {
    throw new Fault(400, 'INVALID_INPUT', '代转线路至少包含出发、代转和接收三处接力站')
  }
  return Object.freeze({
    id: identifier(value.id, 'route.id'),
    revision: integer(value.revision, 'route.revision', 1),
    state: enumeration(value.state, 'route.state', ROUTE_STATES),
    transit: true,
    path,
  })
}

function readPath(value) {
  const hops = list(value, 'route.path', 8).map(readHop)
  unique(hops.map(hop => hop.federation), 'route.path')
  if (hops.length < 2) {
    throw new Fault(400, 'INVALID_INPUT', '线路至少需要出发与接收两处接力站')
  }
  return Object.freeze(hops)
}

export function readAgreement(config) {
  shape(config, 'interlink', ['version', 'self', 'peers', 'routes'])
  integer(config.version, 'version', 1, 1)
  shape(config.self, 'self', ['federation', 'relayKeyId', 'sealPublicKey'], ['sealPrivateKey'])
  const self = {
    federation: identifier(config.self.federation, 'self.federation'),
    relayKeyId: identifier(config.self.relayKeyId, 'self.relayKeyId'),
    sealPublicKey: x25519Public(config.self.sealPublicKey, 'self.sealPublicKey')
      .export({ type: 'spki', format: 'der' }).toString('base64url'),
    sealPrivateKey: undefined,
  }
  if (config.self.sealPrivateKey !== undefined) {
    let key
    try {
      const pem = pemText(config.self.sealPrivateKey, 'self.sealPrivateKey')
      key = createPrivateKey(Buffer.from(pem))
    } catch {
      throw new Fault(400, 'INVALID_INPUT', 'self.sealPrivateKey 无法读取 X25519 私钥')
    }
    if (key.asymmetricKeyType !== 'x25519') {
      throw new Fault(400, 'INVALID_INPUT', '密封私钥需要使用 X25519')
    }
    const derived = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64url')
    if (derived !== self.sealPublicKey) {
      throw new Fault(400, 'INVALID_INPUT', '密封私钥与登记公钥不配对')
    }
    self.sealPrivateKey = key
  }
  const peers = list(config.peers, 'peers', 16).map(readPeer)
  unique(peers.map(peer => peer.federation), 'peers')
  if (peers.some(peer => peer.federation === self.federation)) {
    throw new Fault(400, 'INVALID_INPUT', '对端联盟不能包含本联盟')
  }
  const peerMap = new Map(peers.map(peer => [peer.federation, peer]))
  const routes = list(config.routes, 'routes', 256).map(route =>
    Object.hasOwn(route, 'transit') ? readTransitRoute(route) : readFullRoute(route))
  unique(routes.map(route => route.id), 'routes')
  const routeMap = new Map()
  for (const route of routes) {
    const position = route.path.findIndex(hop =>
      hop.federation === self.federation && hop.relayKeyId === self.relayKeyId)
    if (position < 0) {
      throw new Fault(400, 'INVALID_INPUT', '线路 ' + route.id + ' 未包含本接力站')
    }
    for (const hop of route.path) {
      if (hop.federation === self.federation) {
        continue
      }
      const peer = peerMap.get(hop.federation)
      if (!peer || peer.relayKeyId !== hop.relayKeyId || peer.relayPublicKey !== hop.relayPublicKey) {
        throw new Fault(400, 'INVALID_INPUT', '线路 ' + route.id + ' 的接力站与对端登记不符')
      }
    }
    if (!route.transit) {
      if (position !== 0 && position !== route.path.length - 1) {
        throw new Fault(400, 'INVALID_INPUT', '含馆站细节的线路只允许出发或接收接力站持有')
      }
      const endpoint = route.path[position]
      if (endpoint.federation !== self.federation) {
        throw new Fault(400, 'INVALID_INPUT', '线路端点与本联盟不一致')
      }
    }
    routeMap.set(route.id, { ...route, position })
  }
  const agreement = {
    version: 1,
    self: Object.freeze(self),
    peers: peerMap,
    routes: routeMap,
  }
  agreement.hopKey = function (route, index) {
    const hop = route.path[index]
    if (hop.federation === self.federation) {
      return ed25519Public(hop.relayPublicKey, 'path.relayPublicKey')
    }
    const peer = peerMap.get(hop.federation)
    if (!peer || peer.relayPublicKey !== hop.relayPublicKey) {
      throw new Fault(400, 'INVALID_INPUT', '线路接力站公钥缺少对端登记')
    }
    return peer.relayKey
  }
  return agreement
}

export function routeRole(route, agreement) {
  if (route.transit) {
    return 'transit'
  }
  return route.origin.federation === agreement.self.federation ? 'origin' : 'destination'
}

export function policySnapshot(route) {
  return {
    id: route.id,
    revision: route.revision,
    state: route.state,
    transit: route.transit,
    path: route.path.map(hop => ({
      federation: hop.federation,
      relayKeyId: hop.relayKeyId,
      relayPublicKey: hop.relayPublicKey,
      endpoint: hop.endpoint,
    })),
    ...(route.transit ? {} : {
      origin: { ...route.origin },
      destination: { ...route.destination, returnHubs: [...route.destination.returnHubs] },
    }),
  }
}
