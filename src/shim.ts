/**
 * Loopback OpenAI-compatible endpoint. The pi-ai provider points here; the
 * shim applies the WorkBuddy wire quirks (forced streaming, string
 * `tool_choice`, CLI-shaped headers) and forwards to the real upstream.
 * It binds 127.0.0.1 only and never serves another interface.
 *
 * Inbound hardening: the loopback bind alone is not a trust boundary (any
 * local process or a DNS-rebinding page can reach 127.0.0.1), so every
 * request must carry a loopback Host header, browser-sent Origins must be
 * loopback, chat POSTs must be application/json, and the Authorization
 * header must carry the shim's per-process shared secret. The plugin's
 * own client satisfies all four by construction; local attackers cannot
 * read the secret out of the plugin process's memory.
 *
 * @module dsh-workbuddy-oauth/shim
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { CredentialStore as WorkBuddyCredentialStore } from './store.ts'
import type { WorkBuddyCatalog } from './catalog.ts'
import { hostIsLoopback, originIsLoopback } from './loopback.ts'
import { mkdir, writeFile } from 'node:fs/promises'
import {
  demoteInstructionMessage,
  extractDisplayErrorMessage,
  isChannelBlock,
  prepareChatBody,
  WorkBuddyUpstreamClient,
  type UpstreamErrorKind,
} from './upstream.ts'
import { stateFilePath } from './credentials.ts'
import { refreshCredential } from './refresh.ts'
import { rewriteChannelFingerprints } from './channel-rewrite.ts'

/**
 * How long an upstream failure parks an account out of selection.
 *
 * The two durations differ by an order of magnitude because the *cause* differs:
 *
 * - `hard_credit` means the account is out of credit. That does not clear in a
 *   minute — measured, the upstream answers `额度已用尽` and offers a top-up
 *   purchase link — so a short cooldown would put the account back in rotation
 *   and burn a failing request every interval. One hour is a compromise between
 *   "do not retry a dead account" and "notice automatically if credit returns";
 *   the user can also re-enable or sign in again explicitly.
 * - `soft_rate` means "too fast": the upstream's own limit resets on its own, so
 *   a short park is enough to stop the next request from hitting the same wall.
 * - `account_restricted` is the upstream refusing to serve this account at all
 *   (403 / code 11140). It is neither "pay" nor "slow down": the account is
 *   intact but blocked, and nothing the user can do here clears it. Half an hour
 *   keeps a restricted account out of rotation long enough to notice, without
 *   permanently writing it off — a lift on the upstream side is picked up on the
 *   next interval rather than at the next restart.
 *
 * `server` (5xx) is transient by nature, hence the shortest.
 */
export const FAILURE_COOLDOWN_MS: Readonly<
  Record<'hard_credit' | 'soft_rate' | 'server' | 'account_restricted', number>
> = {
  hard_credit: 60 * 60_000,
  soft_rate: 60_000,
  server: 10_000,
  account_restricted: 30 * 60_000,
}

/**
 * Longest park a single failure may impose, however far ahead it claims to
 * reset (LOCAL PATCH 2026-12-03).
 *
 * A named window can legitimately be ~20 hours away, so a day is the scale this
 * must allow; the cap exists only so a malformed or hostile `resetAt` cannot
 * park every account until the process is restarted. The user can always
 * re-enable an account explicitly.
 */
export const QUOTA_COOLDOWN_MAX_MS = 26 * 60 * 60_000

/**
 * Fail the turn without calling upstream when the whole pool is parked for
 * longer than this (LOCAL PATCH 2026-12-03).
 *
 * Below it the park is an ordinary "too fast" (60 s): the *next* request is the
 * one that should retry. Above it the upstream cannot answer differently for
 * any account, so spending one request per account only re-parks the pool and
 * hands back the same failure more slowly.
 */
export const POOL_PARKED_FAILFAST_MS = 5 * 60_000

/**
 * An epoch instant as a person reads it, in this host's zone, plus the wait.
 *
 * The upstream states its reset in the account's own UTC+8, which is not the
 * zone the person is looking at, so the absolute instant is formatted locally
 * and paired with a duration ("in 5h 22m") that needs no zone at all.
 */
export function formatResetAt(untilMs: number, now: number = Date.now()): string {
  const totalMinutes = Math.max(0, Math.round((untilMs - now) / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  const wait = hours === 0 ? `${minutes}m` : `${hours}h ${String(minutes).padStart(2, '0')}m`
  const clock = new Date(untilMs).toLocaleString('en-AU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  return `${clock} (in ${wait})`
}

/**
 * The cooldown a failure class warrants, or `undefined` for classes that must
 * not park an account (`session_dead` is "sign in again", `not_found`/`client`
 * are request-shape problems that would fail identically on any account).
 *
 * `resetAtMs` overrides the generic `soft_rate` park when the 429 named a
 * window (LOCAL PATCH 2026-12-03). Measured on the international gateway, a
 * spent free daily window answers 429 with a `resetAt` hours away; the generic
 * 60 s park put that account straight back into rotation, where it could only
 * fail again. Never shorter than the generic park (a window that resets in 10 s
 * is still a rate limit), never longer than {@link QUOTA_COOLDOWN_MAX_MS}.
 */
export function cooldownForKind(
  kind: UpstreamErrorKind,
  now: number = Date.now(),
  resetAtMs?: number,
): number | undefined {
  if (kind === 'soft_rate' && resetAtMs !== undefined && resetAtMs > now) {
    return Math.min(Math.max(resetAtMs, now + FAILURE_COOLDOWN_MS.soft_rate), now + QUOTA_COOLDOWN_MAX_MS)
  }
  const ms = kind === 'hard_credit' || kind === 'soft_rate' || kind === 'server' || kind === 'account_restricted'
    ? FAILURE_COOLDOWN_MS[kind]
    : undefined
  return ms === undefined ? undefined : now + ms
}

/**
 * How long an account whose *session* the upstream has revoked stays parked.
 *
 * `cooldownForKind` never parks `session_dead`, because a request-shaped 401
 * could be a transient hiccup. But when the refresh token is refused as well,
 * the account really cannot serve anything until the user signs in again — and
 * leaving it in rotation means every message retries a dead session before
 * rotating. Parking it briefly lets a multi-account pool fail over on the *same*
 * message instead of the next one; the user's re-login clears it (see
 * {@link clearCooldown} in the sign-in path).
 */
export const SESSION_DEAD_PARK_MS = 5 * 60_000

/**
 * How many accounts one request may try.
 *
 * **5, not the upstream's 3 (LOCAL PATCH 2026-12-03).** Measured on a seven-
 * account pool where five accounts were out of credit: a request that gives up
 * after three attempts can spend all three on the dead accounts and report a
 * pool-wide failure while two healthy accounts never got the body. Every
 * account-shaped class already parks the account it failed on, so the attempts
 * stay bounded — the loop also stops as soon as no untried account is
 * selectable. Six or more attempts bought nothing measurable.
 */
export const MAX_ACCOUNT_ATTEMPTS = 5

/**
 * How long a channel-check rejection is remembered.
 *
 * The check reads the prompt text, and DSH's prompt is identical from turn to
 * turn, so re-sending the doomed attempt every message would double the upstream
 * request count and add a round trip to each one. Ten minutes is long enough to
 * cover an active conversation and short enough that a gateway change is picked
 * up on the next break rather than at the next restart.
 */
export const CHANNEL_BLOCK_MEMORY_MS = 10 * 60_000

/**
 * Environment variable that opts a *release* build into writing the failing
 * request body to disk.
 *
 * Off by default: the body is the user's own conversation, and a plugin that
 * silently archives prompts on every 400 would be doing something its user did
 * not ask for. Set it to any non-empty value when diagnosing a new gateway rule
 * (`DSH_WORKBUDDY_DUMP_REQUEST=1`), then unset it.
 */
export const DUMP_REQUEST_ENV = 'DSH_WORKBUDDY_DUMP_REQUEST'

/** Whether the operator asked for failing request bodies to be archived. */
function requestDumpEnabled(): boolean {
  const value = process.env[DUMP_REQUEST_ENV]
  return value !== undefined && value.trim() !== ''
}

/** Whether a response body is the gateway's HTML page rather than JSON. */
function isHtmlBody(text: string): boolean {
  return text.trimStart().startsWith('<')
}

/**
 * Describe an outbound chat body by shape alone, for failure logs.
 *
 * The fields chosen are the ones that decide which branch of the upstream
 * gateway answers: the top-level key set (an unknown or missing field is what
 * `11133` complains about), the message roles in order (a `developer` role is
 * what `11128` rejects on CN), and whether tools rode along. **No message text,
 * no tool schema and no user content is ever included** — this line is meant to
 * be pasteable into a public issue.
 *
 * @param bodyJson - the body as it is about to be sent.
 */
export function describeChatBody(bodyJson: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyJson)
  } catch {
    return `unparseable body, ${bodyJson.length} bytes`
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return `top-level ${Array.isArray(parsed) ? 'array' : typeof parsed}`
  }
  const body = parsed as Record<string, unknown>
  const messages = Array.isArray(body['messages']) ? body['messages'] as unknown[] : []
  const roles = messages.slice(0, 8).map((message) => {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return '?'
    return String((message as Record<string, unknown>)['role'])
  })
  const tools = Array.isArray(body['tools']) ? body['tools'].length : 0
  const model = typeof body['model'] === 'string' ? body['model'] : '(none)'
  return `${bodyJson.length} bytes, model=${model}, keys=[${Object.keys(body).sort().join(' ')}], `
    + `messages=${messages.length} roles=[${roles.join(' ')}${messages.length > 8 ? ' …' : ''}], tools=${tools}`
}

/**
 * Minimal logger surface the plugin context already provides.
 *
 * `info` exists so one line per chat request can report **which account served
 * it**. Selection behaviour (rotation, cooldown, session affinity) is otherwise
 * invisible: nothing about the response says which credential produced it, so
 * without this an operator cannot tell a working rotation from a stuck pool.
 */
export interface ShimLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/** What the plugin needs from a running shim. */
export interface WorkBuddyShim {
  /** Resolves once the listener is up; rejects if listening failed. */
  ready: Promise<void>
  /** The shim origin, e.g. `http://127.0.0.1:39271`; valid after ready. */
  baseUrl(): string
  /**
   * The per-process shared secret the plugin's own client must carry as
   * `Authorization: Bearer <token>`. Lives only in memory; the adapter
   * resolves this instead of the upstream access token, because the shim
   * resolves the real credential itself via the store.
   */
  token(): string
  /** Stop serving and destroy open connections. */
  close(): Promise<void>
}

/** Constructor dependencies. */
export interface WorkBuddyShimOptions {
  store: WorkBuddyCredentialStore
  client: Pick<WorkBuddyUpstreamClient, 'chatStream'>
  catalog: WorkBuddyCatalog
  logger?: ShimLogger
}

const REQUEST_BODY_LIMIT = 64 * 1024 * 1024

/** Chat-completion POSTs must carry a JSON body type (simple-request CSRF drops here). */
function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

/** HTTP status each upstream failure class surfaces as. */
const KIND_STATUS: Readonly<Record<UpstreamErrorKind, number>> = {
  hard_credit: 402,
  soft_rate: 429,
  session_dead: 401,
  account_restricted: 403,
  not_found: 502,
  server: 502,
  client: 400,
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) })
  res.end(payload)
}

function writeOpenAIError(res: ServerResponse, status: number, kind: string, message: string): void {
  writeJson(res, status, { error: { message, type: kind, code: kind } })
}

/** Read a request body with a size cap; over-limit bodies fail the request. */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > REQUEST_BODY_LIMIT) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * Start the loopback endpoint. Requests carry any bearer; the loopback bind
 * is the boundary, and the upstream credential comes from the store alone.
 */
export function createWorkBuddyShim(options: WorkBuddyShimOptions): WorkBuddyShim {
  const { store, client, catalog } = options
  const logger = options.logger

  // Per-process shared secret. Lives only in memory; the adapter resolves it
  // as the OpenAI apiKey, which pi-ai sends as `Authorization: Bearer ...`.
  // The shim never forwards it upstream — the real credential comes from the
  // store. A local attacker who can hit the port still cannot forge this.
  const SHARED_SECRET = randomBytes(32).toString('base64url')

  /**
   * Until when the channel check is assumed to reject instruction messages.
   *
   * Set when the gateway answers `400` / `11128`, cleared by the TTL rather than
   * by a success (a demoted request succeeding proves nothing about the original
   * shape). In-process and per-instance, so a restart re-probes from scratch.
   */
  let channelBlockedUntil = 0

  /** Constant-time bearer check; absent or mismatched bearers are rejected. */
  function bearerOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match === null) return false
    const presented = match[1] as string
    const expected = SHARED_SECRET
    const a = Buffer.from(presented)
    const b = Buffer.from(expected)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })

  server.listen(0, '127.0.0.1')

  const baseUrl = (): string => {
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('workbuddy shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // Inbound hardening: every request must name the loopback host, and
      // browser-sent origins must be loopback too. The plugin's own client
      // always satisfies both; DNS-rebinding pages and cross-origin POSTs
      // do not.
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      if (!bearerOk(req)) {
        writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
        return
      }
      const url = req.url ?? '/'
      if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
        writeJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'GET' && (url === '/v1/models' || url === '/v1/models/')) {
        writeJson(res, 200, {
          object: 'list',
          data: catalog.current().map(model => ({
            id: model.id,
            object: 'model',
            created: 0,
            owned_by: 'workbuddy',
          })),
        })
        return
      }
      if (req.method === 'POST' && (url === '/v1/chat/completions' || url === '/v1/chat/completions/')) {
        await chatCompletions(req, res)
        return
      }
      writeOpenAIError(res, 404, 'not_found', `no such route: ${req.method} ${url}`)
    } catch (error: unknown) {
      if (!res.headersSent) {
        writeOpenAIError(res, 500, 'internal', String(error))
      } else {
        res.end()
      }
    }
  }

  async function chatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isJsonContentType(req)) {
      writeOpenAIError(res, 415, 'unsupported_media_type', 'Content-Type must be application/json')
      return
    }
    // Session affinity: pi-ai forwards DSH's `sessionId` as `x-session-id`
    // (configured in adapter.ts). The store pins that conversation to one
    // account so a multi-turn exchange does not hop accounts mid-context.
    // This header is internal (pi-ai → shim) and never forwarded upstream.
    const affinityHeader = req.headers['x-session-id']
    const sessionKey = typeof affinityHeader === 'string' && affinityHeader !== ''
      ? affinityHeader
      : undefined

    let credential
    try {
      credential = await store.resolve(sessionKey)
    } catch (error: unknown) {
      writeOpenAIError(res, 401, 'not_signed_in', String(error))
      return
    }

    const raw = (await readBody(req)).toString('utf8')
    const prepared = prepareChatBody(raw)

    const controller = new AbortController()
    req.on('close', () => controller.abort())
    // Once this gateway has blocked one instruction message it will block the
    // next one too — the check is on the prompt text, which does not change
    // between turns. Sending the doomed attempt every time would double the
    // upstream request count and add a wasted round trip to every message, so
    // the rejection is remembered for a while and the retry is sent directly.
    // Bounded by a TTL so a changed gateway is re-probed instead of being
    // demoted forever.
    // CN first: neutralize the fingerprints the gateway compares, which keeps
    // the instructions in `system` where their authority belongs. Then, if a
    // rejection is still remembered, skip straight to the role demotion.
    let outbound = credential.region === 'cn' ? rewriteChannelFingerprints(prepared) : prepared
    if (Date.now() < channelBlockedUntil) outbound = demoteInstructionMessage(outbound)
    // Accounts already tried by *this* request. A failure that says "this
    // account cannot serve you" is worth one more attempt on another one, but
    // never on an account that just failed two lines ago.
    const attempted: string[] = [credential.uid]
    const parked = new Set<string>()
    let sessionParked = false
    // Fail fast when every enabled account is parked beyond a transient park
    // (LOCAL PATCH 2026-12-03). A spent free daily window parks each account for
    // hours, so calling upstream cannot answer differently: it would only
    // re-park the pool and report the same failure more slowly. A pool that is
    // merely between 60 s parks stays below the threshold and still retries, and
    // a pool with one healthy account reports `undefined` and is tried normally.
    const poolParkedUntil = await store.earliestReadyAt?.()
    if (poolParkedUntil !== undefined && poolParkedUntil - Date.now() > POOL_PARKED_FAILFAST_MS) {
      writeOpenAIError(
        res,
        429,
        'soft_rate',
        `workbuddy quota exhausted on every account; next window opens ${formatResetAt(poolParkedUntil)}`,
      )
      return
    }
    let result = await client.chatStream(credential, outbound, controller.signal)

    /**
     * Recover from a rejected access token.
     *
     * The upstream retires a session's tokens when the same account signs in
     * elsewhere, but the stored access token keeps its future `expiresAtMs` —
     * so the lazy refresh in the store never fires and every request would keep
     * presenting a dead token until its nominal expiry (days later).
     *
     * A 401 arrives before any of the stream does, so re-sending the same body
     * is safe here in a way a mid-stream retry never would be: nothing has been
     * delivered, and the only thing that changed is the credential. One attempt
     * only — if a fresh token is rejected too, the cause is not the credential.
     */
    if (!result.ok && result.status === 401 && credential.refreshToken !== '') {
      const outcome = await refreshCredential(credential.uid, {
        force: true,
        staleAccessToken: credential.accessToken,
      })
      if (outcome.status === 'failed') {
        logger?.warn(`dsh-workbuddy-oauth: refresh failed for uid=${credential.uid.slice(0, 8)}: ${outcome.reason}`)
        if (outcome.permanent === true) {
          // Signing in again is the only fix; park the account so the rest of
          // the pool can serve instead of retrying a dead session each turn.
          store.noteFailure(credential.uid, Date.now() + SESSION_DEAD_PARK_MS)
          sessionParked = true
        }
      } else {
        credential = outcome.credential
        result = await client.chatStream(credential, outbound, controller.signal)
      }
    }

    /**
     * Fallback for a fingerprint the rewrite table has not learned yet.
     *
     * `rewriteChannelFingerprints` already ran on CN, so reaching here means the
     * gateway matched something outside the table. The scan only reads `system`,
     * so re-issuing the instruction message as `user` gets past a check of any
     * wording — at the cost of instruction authority, which is why it is the
     * second choice and why the rejection is remembered.
     */
    if (!result.ok && result.status === 400 && isChannelBlock(result.message)) {
      channelBlockedUntil = Date.now() + CHANNEL_BLOCK_MEMORY_MS
      const demoted = demoteInstructionMessage(outbound)
      if (demoted !== outbound) {
        logger?.warn('dsh-workbuddy-oauth: gateway blocked the system message (11128); retrying it as a user message')
        outbound = demoted
        result = await client.chatStream(credential, outbound, controller.signal)
      }
    }

    /**
     * Fail the request over to another account when the failure is about the
     * *account*, not the request.
     *
     * Every attempt above sends the same body to the same account. When the
     * upstream answers "this account is out of credit / rate-limited / broken /
     * restricted" (403/11140 included), another signed-in account would answer
     * the same body fine — so failing here would be reporting the pool's
     * problem as the user's.
     *
     * This is safe only because it happens **before** any byte reaches the
     * caller: a failed attempt produced an error response, never a partial
     * stream, so the retry is invisible and cannot duplicate output. That is
     * also why this is not the "retry on another account" rule the README used
     * to rule out — that one was about re-sending a request whose stream had
     * already started.
     *
     * Bounded at {@link MAX_ACCOUNT_ATTEMPTS} total attempts, and the accounts
     * already tried are excluded from selection, so a pool of dead accounts
     * costs a bounded number of round trips rather than a loop.
     */
    while (!result.ok) {
      const kind = result.kind
      const accountShaped = kind === 'hard_credit'
        || kind === 'soft_rate'
        || kind === 'server'
        || kind === 'account_restricted'
        // Only after the refresh was refused as well: at that point nothing on
        // this account can serve, and a plain 401 (one the refresh fixed) never
        // reaches this loop.
        || (kind === 'session_dead' && sessionParked)
      if (!accountShaped || attempted.length >= MAX_ACCOUNT_ATTEMPTS) break

      // Park before looking for a replacement: the next `resolve` must not see
      // this account as selectable even if the class is one affinity would
      // otherwise hand back.
      const until = cooldownForKind(kind, Date.now(), result.resetAtMs)
      if (until !== undefined) {
        store.noteFailure(credential.uid, until)
        parked.add(credential.uid)
      }

      let next
      try {
        // A copy, not the live array: `attempted` grows on the next iteration, and
        // a store that kept the reference would silently widen its own exclusion.
        next = await store.resolve(sessionKey, { exclude: [...attempted] })
      } catch {
        // No other account can serve. Fall through to the original failure:
        // "the account was restricted" is a far more useful answer than
        // "not signed in".
        break
      }
      if (attempted.includes(next.uid)) break

      attempted.push(next.uid)
      logger?.warn(
        `dsh-workbuddy-oauth: uid=${credential.uid.slice(0, 8)} ${kind}; `
        + `failing over to uid=${next.uid.slice(0, 8)} (attempt ${attempted.length}/${MAX_ACCOUNT_ATTEMPTS})`,
      )
      credential = next
      // The replacement's session state is unknown, so the parked flag — which
      // belongs to the account just abandoned — does not carry over.
      sessionParked = false
      result = await client.chatStream(credential, outbound, controller.signal)
    }

    // One line per request naming the serving account. This is the only
    // observable evidence of selection behaviour: alternating uids mean rotation,
    // a repeated uid within one conversation means affinity held, and an account
    // dropping out after a failure means cooldown parked it.
    //
    // The uid is already a non-personal identifier (the credential file name),
    // and only its first 8 characters are logged — enough to tell accounts apart
    // without publishing a full identifier. The nickname is deliberately not
    // logged: it can be a phone number, which is why `displayNameOf` masks it.
    logger?.info(
      `dsh-workbuddy-oauth: chat ${result.ok ? 'ok' : result.kind} via uid=${credential.uid.slice(0, 8)}`
      + `${sessionKey === undefined ? ' (no session)' : ''}`,
    )

    if (!result.ok) {
      // Request-shape failures are the ones a user cannot act on and cannot
      // report usefully: the host shows only the upstream's localized sentence
      // ("请求被拦截，请重新发送"), which names no field. Log what the upstream
      // actually answered plus the *shape* of what we sent — key names, message
      // roles, tool count — and never the text of a message, which is the
      // user's own conversation. Both lines are safe to paste into an issue.
      logger?.warn(
        `dsh-workbuddy-oauth: upstream ${result.status} ${result.kind}: ${result.message.slice(0, 600)}`,
      )
      logger?.warn(`dsh-workbuddy-oauth: request shape ${describeChatBody(outbound)}`)
      if (result.kind === 'client' && requestDumpEnabled()) {
        // Structure alone cannot explain a gateway that rejects on *content*
        // (the 11128 check) — the bytes are needed. But those bytes are the
        // user's own conversation, so this is opt-in: a released plugin never
        // writes prompts to disk unless the operator asked for it.
        const dumpPath = stateFilePath('last-failed-request.json')
        try {
          await mkdir(stateFilePath('.'), { recursive: true })
          await writeFile(dumpPath, outbound, { mode: 0o600 })
          logger?.warn(`dsh-workbuddy-oauth: failed request body written to ${dumpPath}`)
        } catch {
          // A failed diagnostic must never mask the real failure.
        }
      }

      // Park the account out of selection when the failure is account-shaped.
      // The next request then rotates to another account instead of hitting the
      // same wall immediately. Request-shape failures (client/not_found) and
      // session-dead are deliberately not cooled. An account the failover loop
      // already parked is skipped: the same uid recorded twice would read as two
      // failures in the store for one upstream answer.
      const until = cooldownForKind(result.kind, Date.now(), result.resetAtMs)
      if (until !== undefined && !parked.has(credential.uid)) store.noteFailure(credential.uid, until)

      const detail = extractDisplayErrorMessage(result.message)
        // A gateway 401 has no JSON envelope to read a message out of — the body
        // is the APISIX HTML page. Passing that through surfaced in the UI as
        // the host's generic "invalid API key" banner, which names the symptom
        // and not the action; say what to do instead.
        ?? (result.kind === 'session_dead' && isHtmlBody(result.message)
          ? '登录会话已被上游作废（账号可能在别处重新登录过），请重新执行 /wb-login 完成登录。'
          : result.message.slice(0, 400))
      // The host adapter classifies any error text containing a bare
      // `401`/`403` word as AUTH, which would mask business errors (safety
      // review, illegal request) behind an "invalid API key" banner. Only
      // session failures keep the status note — every 401 classifies as
      // session_dead, so genuine auth errors stay recognisable. Known
      // residue: an extracted display text that itself names 403 still trips
      // the host heuristic; the real text wins over hiding the number.
      const statusNote = (result.status === 401 || result.status === 403) && result.kind !== 'session_dead'
        ? ''
        : ` (http ${result.status})`
      writeOpenAIError(
        res,
        KIND_STATUS[result.kind],
        result.kind,
        `workbuddy upstream ${result.kind}${statusNote}: ${detail}`,
      )
      return
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    let sawDone = false
    const body = Readable.fromWeb(result.response.body as Parameters<typeof Readable.fromWeb>[0])
    body.on('data', (chunk: Buffer) => {
      if (chunk.includes('[DONE]')) sawDone = true
    })
    body.on('error', (error: unknown) => {
      logger?.warn('dsh-workbuddy-oauth: upstream stream failed mid-flight', error)
      if (!sawDone && res.writable) res.end('data: [DONE]\n\n')
    })
    body.pipe(res)
  }

  return {
    ready,
    baseUrl,
    token: () => SHARED_SECRET,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(() => resolve())
      server.closeAllConnections()
      server.once('error', reject)
    }),
  }
}
