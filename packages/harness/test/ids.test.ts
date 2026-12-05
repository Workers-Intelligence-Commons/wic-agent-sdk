import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'bun:test'

import { canonicalJson, deterministicUuid, sha256 } from '../src/ids.ts'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const enc = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'))

describe('sha256', () => {
  // Reference values from FIPS 180-4.
  it('gives the reference hashes', () => {
    expect(hex(sha256(enc('')))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(hex(sha256(enc('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(hex(sha256(enc('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    )
  })

  it('matches the Node implementation for every size around the blocks', () => {
    for (let n = 0; n < 200; n++) {
      const data = new Uint8Array(randomBytes(n))
      expect(hex(sha256(data))).toBe(createHash('sha256').update(data).digest('hex'))
    }
  })
})

describe('canonicalJson', () => {
  it('does not depend on key order and omits absent properties', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'é'], c: undefined })).toBe(
      canonicalJson({ a: [true, null, 'é'], b: 1 }),
    )
    expect(canonicalJson({ b: 1, a: { d: 2.5, c: 'x' } })).toBe('{"a":{"c":"x","d":2.5},"b":1}')
  })
})

describe('deterministicUuid', () => {
  it('is a UUID v8 that depends on the content only', () => {
    const id = deterministicUuid({ a: 1, b: ['x'] })
    expect(deterministicUuid({ b: ['x'], a: 1 })).toBe(id)
    expect(deterministicUuid({ a: 2, b: ['x'] })).not.toBe(id)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('lone surrogates', () => {
  it('are hashed, and two strings that differ only by them get different identifiers', () => {
    expect(deterministicUuid(['\uD83D'])).not.toBe(deterministicUuid(['\uDE00']))
    expect(deterministicUuid(['\uD83D'])).not.toBe(deterministicUuid(['\uFFFD']))
    expect(deterministicUuid(['😀'])).toBe(deterministicUuid(['\uD83D\uDE00']))
  })
})
