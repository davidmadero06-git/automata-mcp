import type { H3Event } from 'h3'
import type { AppInstance, AppMcpToken } from './app-db'
import type { Actor } from './org'
import type { OAuthClient } from './oauth-clients'
import {
  clientHost,
  clientKeyFor,
  clientRedirect,
  MAX_STATE,
  parseResource,
  redirectHost,
  redirectLeavesClientHost,
  redirectMatches,
  validPkceChallenge,
} from './oauth-rules'

/**
 * The authorization request (`/oauth/authorize?…`), checked the same way by
 * the consent screen's read (`/api/oauth/authorize/info`) and its decision
 * (`/api/oauth/authorize/decide`) — never trusted from the first to the
 * second.
 *
 * RFC 6749 §4.1.2.1's split: an unusable `client_id` or `redirect_uri` is
 * shown on our page, since sending an error to an unverified address is
 * exactly the open redirect the check prevents. So is a `state` too long to
 * echo: a redirect without it is one the client can't match to its request.
 * Every later problem goes back to the client as `error=` on its own redirect,
 * with `state` and `iss`.
 */

export interface AuthorizeRequest {
  issuer: string
  client: OAuthClient
  redirectUri: string
  codeChallenge: string
  state?: string
  /** The connector URL the client is signing in for; `instance` absent = bare `/mcp` (a picker). */
  resource: { resource: string, instance?: string }
  /** `mcp_tokens.oauth_client_key` for a grant from this client. */
  clientKey: string
}

export type CheckedAuthorize =
  | { ok: true, request: AuthorizeRequest }
  | { ok: false, redirect: string }

function single(query: Record<string, unknown>, key: string): string | undefined {
  const value = query[key]
  // A bare `?key` arrives as null from the browser's router: absent.
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw createError({ statusCode: 400, statusMessage: `This sign-in link repeats “${key}”. Start the connection again from the app.` })
  }
  return value
}

/**
 * Check an authorization request. Throws 400 (shown on our page) for a client
 * or redirect URI we cannot trust, or a `state` we cannot echo; 404 while
 * OAuth is off. Resolving a metadata-document client may fetch it (see
 * `resolveClientForConsent`).
 */
export async function checkAuthorizeRequest(query: Record<string, unknown>, userId: string): Promise<CheckedAuthorize> {
  const issuer = oauthIssuer()
  if (!issuer) throw createError({ statusCode: 404, statusMessage: 'Not Found' })

  const client = await resolveClientForConsent(single(query, 'client_id'), userId)
  const redirectUri = single(query, 'redirect_uri')
  if (!redirectMatches(client.redirectUris, redirectUri)) {
    throw createError({
      statusCode: 400,
      statusMessage: 'This sign-in link returns to an address the app did not register, so it was stopped. Start the connection again from the app.',
    })
  }

  const state = single(query, 'state')
  if (state !== undefined && state.length > MAX_STATE) {
    console.warn(`[oauth] sign-in from ${redirectHost(redirectUri)} refused: state is ${state.length} characters, over ${MAX_STATE}`)
    throw createError({
      statusCode: 400,
      statusMessage: 'This sign-in link is longer than Automata accepts, so it was stopped. Contact support and name the app you are connecting.',
    })
  }
  const refuse = (error: string, description: string): CheckedAuthorize =>
    ({ ok: false, redirect: clientRedirect(redirectUri, issuer, state, { error, error_description: description }) })

  if (single(query, 'response_type') !== 'code') return refuse('unsupported_response_type', 'only response_type=code is supported')
  const challenge = single(query, 'code_challenge')
  if (single(query, 'code_challenge_method') !== 'S256' || !validPkceChallenge(challenge)) {
    return refuse('invalid_request', 'PKCE with code_challenge_method=S256 is required')
  }
  const rawResource = single(query, 'resource')
  const resource = rawResource === undefined ? { resource: `${issuer}/mcp` } : parseResource(issuer, rawResource)
  if (!resource) return refuse('invalid_target', 'resource is not an MCP endpoint of this server')

  const clientKey = clientKeyFor(client, redirectUri)
  if (!clientKey) return refuse('invalid_request', 'redirect_uri is not usable')

  return { ok: true, request: { issuer, client, redirectUri, codeChallenge: challenge, state, resource, clientKey } }
}

/** The "Back to the app" answer: `error=access_denied` on the client's redirect. */
export function deniedRedirect(request: AuthorizeRequest, description?: string): string {
  return clientRedirect(request.redirectUri, request.issuer, request.state, {
    error: 'access_denied',
    ...(description && { error_description: description }),
  })
}

/**
 * Refuse a state-changing consent request from anywhere but our own page.
 * The session cookie is SameSite=Lax, which stops a cross-site POST from
 * carrying it — but issuing a credential is worth a check that does not lean
 * on one cookie attribute. `Origin` must be the issuer; a browser that sends
 * none must say `Sec-Fetch-Site: same-origin`.
 */
export function assertSameOrigin(event: H3Event, issuer: string): void {
  const origin = getRequestHeader(event, 'origin')
  if (origin !== undefined ? origin === issuer : getRequestHeader(event, 'sec-fetch-site') === 'same-origin') return
  throw createError({ statusCode: 403, statusMessage: 'This request did not come from the sign-in page.' })
}

/** One option on the consent screen for one connection. */
export interface ConsentConnection {
  id: string
  name: string
  kind: AppInstance['kind']
  /** May approve a new grant with a scope (admin, or the member who created it). */
  canManage: boolean
  /** The viewer's own live tokens, any of which this sign-in may take over. */
  tokens: Array<{
    id: string
    label: string
    expiresAt?: string
    /** Already this client's grant: the natural choice on a repeat sign-in. */
    sameClient: boolean
    /** Signed in from another app: that app is signed out if this one takes it. */
    otherClient: boolean
    /** A pasted `wamcp_` token: its secret stops working if this sign-in takes it. */
    pasted: boolean
  }>
  /** A request of the viewer's is waiting for approval on this connection. */
  pendingRequest: boolean
}

/** The consent screen's view of who is asking, for whom, and over what. */
export interface ConsentInfo {
  client: { name?: string, host: string, verified: boolean, redirectElsewhere: boolean, redirectHost: string }
  account: { email: string }
  /** The connector URL names one connection; the picker is not shown. */
  resourceFixed: boolean
  connections: ConsentConnection[]
  /** `resourceFixed` and the viewer cannot reach that connection (or it does not exist). */
  unreachable: boolean
  cancelUrl: string
}

/** Everything the consent screen shows. Reads only; spends nothing. */
export async function consentInfo(actor: Actor, request: AuthorizeRequest): Promise<ConsentInfo> {
  const instances = await listInstancesForActor(actor, request.resource.instance)
  const sql = await appDb()
  const ids = instances.map(i => i.id)
  const tokens = ids.length
    ? await sql<AppMcpToken[]>`
        SELECT * FROM app.mcp_tokens
        WHERE instance = ANY(${ids}) AND assigned_to = ${actor.user.id} AND NOT revoked
        ORDER BY created DESC
      `
    : []
  const { host, verified } = clientHost(request.client, request.redirectUri)
  return {
    client: {
      name: request.client.name,
      host,
      verified,
      redirectElsewhere: request.client.kind === 'cimd' && redirectLeavesClientHost(request.client.id, request.redirectUri),
      redirectHost: redirectHost(request.redirectUri),
    },
    account: { email: actor.user.email },
    resourceFixed: request.resource.instance !== undefined,
    unreachable: request.resource.instance !== undefined && instances.length === 0,
    connections: instances.map(instance => ({
      id: instance.id,
      name: instance.label || instance.name,
      kind: instanceKind(instance),
      canManage: actorManages(actor, instance),
      tokens: tokens.filter(t => t.instance === instance.id && tokenIsLive(t)).map(t => ({
        id: t.id,
        label: t.label || 'Untitled token',
        expiresAt: t.expires_at,
        sameClient: t.oauth_client_key === request.clientKey,
        otherClient: Boolean(t.oauth_client_key) && t.oauth_client_key !== request.clientKey,
        pasted: !t.oauth_client_id && t.secret_issued !== false,
      })),
      pendingRequest: tokens.some(t => t.instance === instance.id && isPendingRequest(t)),
    })),
    cancelUrl: deniedRedirect(request),
  }
}

/** The viewer's own live token on a connection, for a collection. */
export async function ownLiveToken(actor: Actor, instanceId: string, tokenId: string): Promise<AppMcpToken | undefined> {
  const sql = await appDb()
  const [token] = await sql<AppMcpToken[]>`
    SELECT * FROM app.mcp_tokens WHERE id = ${tokenId} AND instance = ${instanceId} AND assigned_to = ${actor.user.id}
  `
  return token && tokenIsLive(token) ? token : undefined
}
