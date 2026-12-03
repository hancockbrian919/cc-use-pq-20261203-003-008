import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { decodeJson } from '../federation/json.js'
import { readNotice, verifyHop, verifyNoticeSignature } from './notice.js'

const LIMIT = 32_768

export class InterlinkTransportError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'InterlinkTransportError'
    this.code = code
  }
}

function post(url, body, timeoutMs) {
  const secure = url.protocol === 'https:'
  const bytes = Buffer.from(JSON.stringify(body))
  if (bytes.length > LIMIT) {
    throw new InterlinkTransportError('跨联盟通知超过大小限制', 'NOTICE_LIMIT')
  }
  return new Promise((resolve, reject) => {
    let timer
    const finish = value => {
      clearTimeout(timer)
      resolve(value)
    }
    const fail = error => {
      clearTimeout(timer)
      reject(error)
    }
    const send = secure ? httpsRequest : httpRequest
    const request = send(url, {
      method: 'POST',
      ...(secure ? { minVersion: 'TLSv1.2' } : {}),
      headers: { 'content-type': 'application/json', 'content-length': bytes.length },
    }, response => {
      const chunks = []
      let received = 0
      response.on('error', fail)
      response.on('data', chunk => {
        received += chunk.length
        if (received > LIMIT) {
          response.destroy()
          fail(new InterlinkTransportError('跨联盟响应超过大小限制', 'RESPONSE_LIMIT'))
          return
        }
        chunks.push(chunk)
      })
      response.once('end', () => {
        try {
          finish({ status: response.statusCode, body: decodeJson(Buffer.concat(chunks)) })
        } catch (error) {
          fail(error)
        }
      })
      response.on('aborted', () => fail(new InterlinkTransportError('跨联盟响应未完整返回', 'RESPONSE_ABORTED')))
    })
    timer = setTimeout(() => request.destroy(new InterlinkTransportError('跨联盟投递超时', 'NOTICE_TIMEOUT')), timeoutMs)
    request.once('error', error => fail(error instanceof InterlinkTransportError
      ? error : new InterlinkTransportError('跨联盟投递未完成：' + (error.code ?? 'COMMUNICATION'), error.code)))
    request.end(bytes)
  })
}

// 核验逐跳签名链：按通知方向枚举来源至当前位置各跳，回程通知的下标随路径递减。
export function verifyPathSignatures(notice, route, agreement) {
  if (notice.path.length !== route.path.length) {
    throw new InterlinkTransportError('通知路径与协定线路长度不符', 'ROUTE_PATH')
  }
  if (notice.position < 0 || notice.position >= route.path.length) {
    throw new InterlinkTransportError('通知位置超出线路范围', 'ROUTE_PATH')
  }
  const indices = []
  for (let index = 0; notice.direction === 1 ? index <= notice.position : index >= notice.position;
    index += notice.direction) {
    indices.push(index)
  }
  for (const index of indices) {
    const hop = notice.path[index]
    const expected = route.path[index]
    if (hop.federation !== expected.federation || hop.relayKeyId !== expected.relayKeyId) {
      throw new InterlinkTransportError('通知路径上的接力站与协定不符', 'ROUTE_PATH')
    }
    verifyHop(notice, hop, agreement.hopKey(route, index))
  }
  const originIndex = notice.direction === 1 ? 0 : route.path.length - 1
  verifyNoticeSignature(notice, agreement.hopKey(route, originIndex))
}

export function endpointFor(route, position) {
  return new URL('/v1/interlink', route.path[position].endpoint)
}

export async function deliverNotice(route, notice, position, timeoutMs = 8000) {
  // 下游尚未经过的跳保留空签名占位，完整逐跳核验由接收方按其位置执行
  if (!readNoticeShallow(notice)) {
    throw new InterlinkTransportError('跨联盟通知结构不完整', 'NOTICE_MALFORMED')
  }
  return post(endpointFor(route, position), notice, timeoutMs)
}

function readNoticeShallow(notice) {
  try {
    readNotice(notice)
    return true
  } catch {
    return false
  }
}
