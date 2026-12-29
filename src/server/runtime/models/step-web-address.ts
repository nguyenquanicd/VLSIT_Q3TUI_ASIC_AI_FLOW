import { isIP } from 'node:net'

const nonpublicV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['168.63.129.16', 32], // Azure platform virtual IP
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
]

function v4Value(address: string): number {
  return address
    .split('.')
    .reduce((value, octet) => value * 256 + Number(octet), 0)
}

export function isPublicStepWebAddress(address: string): boolean {
  if (address.includes('%')) return false
  const family = isIP(address)
  if (family === 4) {
    const value = v4Value(address)
    return !nonpublicV4.some(([base, bits]) => {
      const size = 2 ** (32 - bits)
      return Math.floor(value / size) === Math.floor(v4Value(base) / size)
    })
  }
  if (family !== 6 || address.includes('.')) return false

  // Only consider global unicast; this excludes mapped/NAT64, local, scoped,
  // multicast and currently unallocated prefixes. Deny special ranges within it.
  const [left, right] = address.toLowerCase().split('::')
  const head = left?.split(':').filter(Boolean) ?? []
  const tail = right?.split(':').filter(Boolean) ?? []
  const groups =
    right === undefined
      ? head
      : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail]
  const [a = 0, b = 0, c = 0] = groups
    .slice(0, 3)
    .map((group) => Number.parseInt(group, 16))
  return (
    a >= 0x2000 &&
    a <= 0x3fff &&
    !(a === 0x2001 && (b <= 0x01ff || b === 0x0db8)) &&
    a !== 0x2002 &&
    !(a === 0x2620 && b === 0x004f && c === 0x8000) &&
    !(a === 0x3fff && b <= 0x0fff)
  )
}
