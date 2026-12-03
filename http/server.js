import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { Fault } from '../federation/contract.js'
import { readDirectory, readRelayKey } from '../federation/directory.js'
import { decodeJson } from '../federation/json.js'
import { receiver } from '../exchange/receiver.js'
import { crossReceiver } from '../exchange/cross-receiver.js'
import { Register } from '../register/store.js'
import { CrossRegister } from '../register/cross-store.js'
import { readAgreement } from '../interlink/agreement.js'
import { Interlink } from '../interlink/processor.js'
import { CROSS_ACTIONS } from '../federation/contract.js'

const MAX_REQUEST_BYTES = 8192
const MEDIA_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i

function header(request, name) {
  const values = request.headersDistinct[name] ?? []
  if (values.length > 1) {
    throw new Fault(400, 'HEADER_REPEATED', '请求头格式不明确')
  }
  return values[0]
}

function contentLength(request) {
  const encoding = header(request, 'content-encoding')
  if (encoding && encoding.toLowerCase() !== 'identity') {
    throw new Fault(415, 'CONTENT_ENCODING', '仅接收未压缩的消息')
  }
  if (!MEDIA_TYPE.test(header(request, 'content-type') ?? '')) {
    throw new Fault(415, 'CONTENT_TYPE', '消息类型应为 application/json')
  }
  const length = header(request, 'content-length')
  if (length === undefined) {
    return null
  }
  if (!/^[0-9]+$/.test(length)) {
    throw new Fault(400, 'CONTENT_LENGTH', '请求长度无效')
  }
  if (Number(length) > MAX_REQUEST_BYTES) {
    throw new Fault(413, 'BODY_LIMIT', '请求超过接收大小')
  }
  return Number(length)
}

function readBody(request, length) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let received = 0
    function cleanup() {
      request.removeListener('data', data)
      request.removeListener('end', end)
      request.removeListener('error', error)
      request.removeListener('aborted', aborted)
    }
    function data(chunk) {
      received += chunk.length
      if (received > MAX_REQUEST_BYTES) {
        request.pause()
        cleanup()
        reject(new Fault(413, 'BODY_LIMIT', '请求超过接收大小'))
        return
      }
      chunks.push(chunk)
    }
    function end() {
      cleanup()
      if (length !== null && received !== length) {
        reject(new Fault(400, 'CONTENT_LENGTH', '实际请求长度与声明不一致'))
        return
      }
      resolve(Buffer.concat(chunks, received))
    }
    function error(cause) {
      cleanup()
      reject(cause)
    }
    function aborted() {
      cleanup()
      reject(new Fault(400, 'BODY_ABORTED', '请求未接收完整'))
    }
    request.on('data', data)
    request.once('end', end)
    request.once('error', error)
    request.once('aborted', aborted)
  })
}

function respond(response, status, body, extra = {}) {
  if (response.destroyed) {
    return
  }
  const bytes = Buffer.from(JSON.stringify(body))
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': bytes.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  })
  response.end(bytes)
}

function handle(receive, interlinkHandlers, log) {
  return async (request, response) => {
    try {
      if (request.url === '/health') {
        if (request.method !== 'GET') {
          respond(response, 405, { error: { code: 'METHOD' } }, { allow: 'GET', connection: 'close' })
          return
        }
        respond(response, 200, { status: 'running' })
        return
      }
      if (request.url === '/v1/interlink') {
        if (!interlinkHandlers) {
          respond(response, 404, { error: { code: 'INTERLINK_DISABLED' } }, { connection: 'close' })
          return
        }
        if (request.method !== 'POST') {
          respond(response, 405, { error: { code: 'METHOD' } }, { allow: 'POST', connection: 'close' })
          return
        }
        const length = contentLength(request)
        const payload = decodeJson(await readBody(request, length))
        const result = await interlinkHandlers.notice(payload)
        respond(response, 200, { status: 200, result })
        return
      }
      if (request.url !== '/v1/messages') {
        respond(response, 404, { error: { code: 'ROUTE' } }, { connection: 'close' })
        return
      }
      if (request.method !== 'POST') {
        respond(response, 405, { error: { code: 'METHOD' } }, { allow: 'POST', connection: 'close' })
        return
      }
      const length = contentLength(request)
      const payload = decodeJson(await readBody(request, length))
      const isCross = CROSS_ACTIONS.includes(payload.action)
      if (isCross && !interlinkHandlers) {
        respond(response, 404, { error: { code: 'INTERLINK_DISABLED', message: '本接力站未开通跨联盟协定' } },
          { connection: 'close' })
        return
      }
      const result = await (isCross ? interlinkHandlers.member : receive)(payload)
      respond(response, result.status, result.body)
    } catch (error) {
      if (error instanceof Fault) {
        respond(response, error.status, {
          error: { code: error.code, message: error.message, details: error.details },
        }, { connection: 'close' })
      } else {
        log({ kind: '请求处理异常', code: error.code ?? 'INTERNAL' })
        respond(response, 503, { error: { code: 'SERVICE_UNAVAILABLE', message: '办理暂时不可确认' } },
          { connection: 'close' })
      }
    }
  }
}

function rejectExpectation(request, response) {
  respond(response, 417, { error: { code: 'EXPECTATION' } }, { connection: 'close' })
}

export function createRelay({ config, relayKeyId, relayPrivateKey, database, tls, agreementConfig,
  clock = Date.now, log = event => process.stderr.write(JSON.stringify(event) + '\n') }) {
  const directory = readDirectory(config)
  const relay = readRelayKey(relayKeyId, relayPrivateKey, directory)
  const register = new Register(database, directory, config)
  let interlink = null
  let crossRegister = null
  if (agreementConfig) {
    const agreement = readAgreement(agreementConfig)
    if (agreement.self.relayKeyId !== relay.keyId) {
      register.close()
      throw new Error('跨联盟协定中的本接力站标识与运行签名键不一致')
    }
    crossRegister = new CrossRegister(register.db, register.sql, agreement, clock)
    interlink = new Interlink({ agreement, relay, crossRegister, clock, log })
  }
  const options = {
    maxHeaderSize: 8192,
    headersTimeout: 5000,
    requestTimeout: 10_000,
    keepAliveTimeout: 2000,
    connectionsCheckingInterval: 1000,
  }
  const listener = handle(
    receiver(directory, relay, register, clock),
    interlink
      ? {
          member: crossReceiver(directory, relay, crossRegister, interlink, clock),
          notice: payload => interlink.handleIncoming(payload),
        }
      : null,
    log,
  )
  let server
  try {
    server = tls
      ? createHttpsServer({ ...options, ...tls, minVersion: 'TLSv1.2' }, listener)
      : createHttpServer(options, listener)
  } catch (error) {
    register.close()
    throw error
  }
  server.maxConnections = 256
  server.maxRequestsPerSocket = 32
  server.setTimeout(12_000, socket => socket.destroy())
  server.on('checkContinue', rejectExpectation)
  server.on('checkExpectation', rejectExpectation)
  let closed = false
  return {
    server,
    register,
    interlink,
    check: () => register.check(),
    crossCheck: () => crossRegister?.check?.() ?? null,
    flush: () => interlink?.flush() ?? [],
    setBlocked: (federation, blocked) => interlink?.setBlocked(federation, blocked),
    listen({ host = '127.0.0.1', port = 0 } = {}) {
      if (!tls && !['127.0.0.1', '::1'].includes(host)) {
        throw new Error('非回环地址必须启用 TLS')
      }
      return new Promise((resolve, reject) => {
        const error = cause => reject(cause)
        server.once('error', error)
        server.listen(port, host, () => {
          server.removeListener('error', error)
          resolve(server.address())
        })
      })
    },
    async close() {
      if (closed) {
        return
      }
      closed = true
      try {
        if (server.listening) {
          await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        }
      } finally {
        interlink?.close()
        register.close()
      }
    },
  }
}
