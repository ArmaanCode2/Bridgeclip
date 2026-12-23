import { lookup } from 'dns/promises'
import { isIP } from 'net'
import { isWebUrl } from './security'

/** Expand an IPv6 literal (`isIP` already accepted it) to its eight 16-bit groups. A dotted IPv4 tail is two groups. */
function ipv6Groups(address: string): number[] | null {
  let hex = address
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number)
    hex = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  } else if (address.includes('.')) return null
  const [head, tail = ''] = hex.split('::')
  const parts = [...(head ? head.split(':') : []), ...(tail ? tail.split(':') : [])]
  // Anything but 1-4 hex digits per group (a zone suffix, say) is not an address this policy reads.
  if (parts.some((part) => !/^[0-9a-f]{1,4}$/i.test(part))) return null
  const left = head ? head.split(':').map((group) => parseInt(group, 16)) : []
  const right = tail ? tail.split(':').map((group) => parseInt(group, 16)) : []
  if (left.length + right.length > 8) return null
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right]
}

/**
 * The IPv4 address a NAT64 network embeds in the well-known prefix 64:ff9b::/96 (RFC 6052), as dotted text,
 * or null. DNS64 answers with such an address for every host that has no IPv6 address of its own (BUG-054).
 */
function nat64Ipv4(groups: number[]): string | null {
  if (groups[0] !== 0x64 || groups[1] !== 0xff9b || groups.slice(2, 6).some((group) => group !== 0)) return null
  return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.')
}

/** Only publicly routable destinations are valid download/banner sources. */
export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113))
  }
  if (isIP(address) === 6) {
    // A zone suffix (fe80::1%eth0) names a local interface: never a public destination.
    if (address.includes('%')) return false
    const groups = ipv6Groups(address)
    if (!groups) return false
    // The NAT64 gateway connects to the embedded IPv4 address, so that address is what must be public.
    const embedded = nat64Ipv4(groups)
    if (embedded) return isPublicAddress(embedded)
    const [g0, g1] = groups
    // Global unicast (2000::/3) minus 6to4, IETF protocol assignments
    // (2001::/23), and documentation (2001:db8::/32, 3fff::/20).
    // Other 2001::/16 addresses include ordinary public space.
    if (g0 < 0x2000 || g0 > 0x3fff || g0 === 0x2002 || (g0 === 0x3fff && g1 < 0x1000)) return false
    if (g0 === 0x2001) {
      return g1 >= 0x200 && g1 !== 0xdb8
    }
    return true
  }
  return false
}

/**
 * Why the clipping engine can't open this link, or null. It downloads from the web's usual ports only
 * (resolve_public_destination in engine/clip_engine/network_policy.py), so a link to another one is refused
 * before the job starts instead of failing in it (BUG-317). Both sides read tests/fixtures/source-ports.json.
 */
export function engineLinkProblem(value: string): string | null {
  const { port } = new URL(value)
  if (port === '' || port === '80' || port === '443') return null
  return `BridgeClip can’t download from this link, because it uses port ${port}. Only the web’s usual ports (80 and 443) work. Download the video yourself, then choose the file here.`
}

export async function assertPublicWebUrl(value: string): Promise<void> {
  if (!isWebUrl(value)) throw new Error('A public HTTP(S) URL is required')
  const hostname = new URL(value).hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) throw new Error('Local network sources are not allowed')
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw new Error('Local network sources are not allowed')
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const addresses = await Promise.race([
      lookup(hostname, { all: true }),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Source hostname lookup timed out')), 5000) })
    ])
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) throw new Error('Source must resolve to a public network address')
  } finally { if (timer) clearTimeout(timer) }
}
