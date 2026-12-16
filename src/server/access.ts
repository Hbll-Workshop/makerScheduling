/**
 * Checks the token Cloudflare Access adds to every request it lets through
 * (`Cf-Access-Jwt-Assertion`), so the API refuses anything that didn't come past Access.
 * https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
 */

export interface AccessConfig {
  /** `myteam`, `myteam.cloudflareaccess.com` or `https://myteam.cloudflareaccess.com`. */
  teamDomain: string
  /** The Access application's Audience (AUD) tag. */
  aud: string
}

interface Jwk extends JsonWebKey {
  kid?: string
}

export type FetchKeys = (certsUrl: string) => Promise<Jwk[]>

/** Who a valid token belongs to. `email` is empty for non-email policies (IP ranges, service tokens). */
export interface AccessIdentity {
  email: string
}

export const teamOrigin = (teamDomain: string): string => {
  const host = teamDomain.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '')
  return `https://${host.includes('.') ? host : `${host}.cloudflareaccess.com`}`
}

const fetchCerts: FetchKeys = async (url) => {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Couldn't fetch Access keys (${response.status})`)
  return ((await response.json()) as { keys?: Jwk[] }).keys ?? []
}

/** Keys per team, refetched when a token names a key we haven't seen (Access rotates them). */
const keyCache = new Map<string, Jwk[]>()

const base64url = (text: string): Uint8Array<ArrayBuffer> => {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=')
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

const decodeJson = (part: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(base64url(part))) as Record<string, unknown>

/** The identity in `token`, or `null` if it isn't a current token for this Access application. */
export async function verifyAccessToken(
  token: string,
  config: AccessConfig,
  now = Date.now(),
  fetchKeys: FetchKeys = fetchCerts,
): Promise<AccessIdentity | null> {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [headerPart, payloadPart, signaturePart] = parts
  let header: Record<string, unknown>
  let payload: Record<string, unknown>
  try {
    header = decodeJson(headerPart)
    payload = decodeJson(payloadPart)
  } catch {
    return null
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null

  const origin = teamOrigin(config.teamDomain)
  const certsUrl = `${origin}/cdn-cgi/access/certs`
  let jwk = keyCache.get(certsUrl)?.find((k) => k.kid === header.kid)
  if (!jwk) {
    const keys = await fetchKeys(certsUrl)
    keyCache.set(certsUrl, keys)
    jwk = keys.find((k) => k.kid === header.kid)
  }
  if (!jwk) return null

  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`)
  let valid: boolean
  try {
    valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, base64url(signaturePart), signed)
  } catch {
    return null
  }
  if (!valid) return null

  const seconds = now / 1000
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!audiences.includes(config.aud)) return null
  if (payload.iss !== origin) return null
  if (typeof payload.exp !== 'number' || payload.exp <= seconds) return null
  if (typeof payload.nbf === 'number' && payload.nbf > seconds + 60) return null
  return { email: typeof payload.email === 'string' ? payload.email : '' }
}

/** Forget cached keys (tests). */
export const clearAccessKeyCache = () => keyCache.clear()
