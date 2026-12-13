// The sync server (../server, docs/server.md): accounts, sessions, isolation, validation, storage
// in the original formats, conflicts, quotas, export and the admin CLI. A real server on a random port.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createApp, type App } from '../../server/app.ts'
import type { Config } from '../../server/config.ts'
import type { Mail } from '../../server/mail.ts'
import { unzip } from '../src/store/savefiles'
import { parseSave } from '../src/data/save'

const temps: string[] = []
function temp() {
  const d = mkdtempSync(join(tmpdir(), 'gbr-test-'))
  temps.push(d)
  return d
}
afterAll(() => { for (const d of temps) rmSync(d, { recursive: true, force: true }) })

function webRoot() {
  const d = temp()
  writeFileSync(join(d, 'index.html'), '<!doctype html><title>x</title>')
  writeFileSync(join(d, 'sw.js'), 'self.addEventListener("fetch", () => {})')
  writeFileSync(join(d, 'manifest.webmanifest'), '{}')
  mkdirSync(join(d, 'assets'))
  writeFileSync(join(d, 'assets', 'index-abc123.js'), 'console.log(1)')
  return d
}

function config(over: Partial<Config> = {}): Config {
  return { port: 0, host: '127.0.0.1', dataDir: temp(), webRoot: webRoot(), cookieSecure: false, trustProxy: true, signup: 'open',
    maxUsers: 1000, quota: 20 * 1024 * 1024, sessionTtl: 24 * 3600 * 1000 * 30, scryptN: 1 << 10, logRequests: false,
    publicUrl: 'https://play.example.test/', postmarkToken: '', postmarkStream: 'outbound', emailFrom: '', ...over }
}

/** Every email the server sent (IMP-111); `mailWorks` false makes sending fail. */
let outbox: Mail[] = []
let mailWorks = true
/** The token of the last link of a kind sent to an address. */
function lastLink(to: string, what: 'confirm' | 'reset'): string | null {
  const m = [...outbox].reverse().find((x) => x.to.toLowerCase() === to.toLowerCase() && x.text.includes(`#${what}=`))
  return m ? /#(?:confirm|reset)=([A-Za-z0-9_-]{43})/.exec(m.text)![1] : null
}

let ipCounter = 0
/** A browser: its own cookie jar and (behind the trusted proxy) its own address. */
class Client {
  cookie = ''
  setCookie = ''
  ip = `10.0.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`
  base: string
  constructor(base: string) { this.base = base }
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { 'X-Forwarded-For': this.ip, ...headers }
    if (method !== 'GET' && !('X-GoldBox' in headers)) h['X-GoldBox'] = '1'
    if (body !== undefined) h['Content-Type'] ??= 'application/json'
    if (this.cookie) h.Cookie = this.cookie
    for (const k of Object.keys(h)) if (h[k] === '') delete h[k]
    const r = await fetch(this.base + path, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
    const sc = r.headers.get('set-cookie')
    if (sc) { this.setCookie = sc; const v = sc.split(';')[0]; this.cookie = v.endsWith('=') ? '' : v }
    const type = r.headers.get('content-type') ?? ''
    const data = type.includes('json') ? await r.json() : new Uint8Array(await r.arrayBuffer())
    return { status: r.status, data: data as any, headers: r.headers }
  }
  /** Sign up and follow the emailed link, as a player would (IMP-111); the sign-up's answer when it was refused. */
  async signup(user: string, password = 'a long password', extra: Record<string, unknown> = {}) {
    const email = (extra.email as string | undefined) ?? `${user.normalize('NFKC').toLowerCase().replace(/[^a-z0-9_-]/g, 'x') || 'x'}@example.test`
    const r = await this.req('POST', '/api/v1/signup', { user, password, email, ...extra })
    if (r.status !== 200) return r
    const token = lastLink(email, 'confirm')
    return token ? this.req('POST', '/api/v1/confirm', { token }) : r
  }
  login(user: string, password = 'a long password') { return this.req('POST', '/api/v1/login', { user, password }) }
  me() { return this.req('GET', '/api/v1/me') }
  put(game: string, kind: string, id: string, base: number, files: { name: string; data: Uint8Array }[] = [], meta: object = {}) {
    return this.req('PUT', `/api/v1/games/${game}/${kind}/${encodeURIComponent(id)}`, { base, meta, files: files.map((f) => ({ name: f.name, data: Buffer.from(f.data).toString('base64') })) })
  }
  get(game: string, kind: string, id: string) { return this.req('GET', `/api/v1/games/${game}/${kind}/${encodeURIComponent(id)}`) }
}

let app: App
let base = ''
async function start(over: Partial<Config> = {}) {
  outbox = []
  mailWorks = true
  app = await createApp(config(over), { mailer: async (m) => { if (!mailWorks) return false; outbox.push(m); return true } })
  base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`
  return app
}
afterEach(async () => { await app?.close() })

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7) & 0xff)

describe('server: public endpoints and headers', () => {
  beforeEach(() => start())
  it('reports health, config and a signed-out /me', async () => {
    const c = new Client(base)
    expect((await c.req('GET', '/api/v1/health')).data).toEqual({ ok: true })
    const cfg = (await c.req('GET', '/api/v1/config')).data
    expect(cfg).toMatchObject({ server: 'goldbox-rerolled', api: 1, signup: 'open', passwordMin: 10 })
    expect((await c.me()).data.user).toBeNull()
  })
  it('sends the security headers on API and static responses', async () => {
    const c = new Client(base)
    for (const p of ['/api/v1/me', '/', '/nope']) {
      const r = await c.req('GET', p)
      expect(r.headers.get('content-security-policy')).toContain("default-src 'self'")
      expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
      expect(r.headers.get('x-content-type-options')).toBe('nosniff')
      expect(r.headers.get('x-frame-options')).toBe('DENY')
      expect(r.headers.get('referrer-policy')).toBe('same-origin')
      expect(r.headers.get('permissions-policy')).toContain('camera=()')
      expect(r.headers.get('strict-transport-security')).toBeNull() // cookies not secure: plain HTTP
    }
  })
  it('serves the app with MIME types and PWA cache rules, and nothing outside it', async () => {
    const c = new Client(base)
    const index = await c.req('GET', '/')
    expect(index.headers.get('content-type')).toContain('text/html')
    expect(index.headers.get('cache-control')).toBe('no-cache')
    const sw = await c.req('GET', '/sw.js')
    expect(sw.headers.get('content-type')).toContain('text/javascript')
    expect(sw.headers.get('cache-control')).toBe('no-cache')
    expect((await c.req('GET', '/manifest.webmanifest')).headers.get('content-type')).toContain('application/manifest+json')
    expect((await c.req('GET', '/assets/index-abc123.js')).headers.get('cache-control')).toContain('immutable')
    const again = await c.req('GET', '/sw.js', undefined, { 'If-None-Match': sw.headers.get('etag')! })
    expect(again.status).toBe(304)
    for (const p of ['/%2e%2e/%2e%2e/etc/passwd', '/..%2f..%2fetc/passwd', '/.hidden', '/assets/%00x', '/assets']) {
      expect((await c.req('GET', p)).status, p).toBe(404)
    }
  })
})

describe('server: HSTS and secure cookies', () => {
  it('marks the cookie Secure with the __Host- prefix and sends HSTS by default', async () => {
    await start({ cookieSecure: true })
    const c = new Client(base)
    const r = await c.signup('secure-one')
    expect(r.status).toBe(200)
    expect(r.headers.get('strict-transport-security')).toContain('max-age=')
    expect(c.setCookie).toMatch(/^__Host-gbr_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=\d+$/)
  })
})

describe('server: sign-up', () => {
  it('validates names and passwords, refuses reserved and taken names, case-insensitively', async () => {
    await start()
    const c = new Client(base)
    for (const [user, pw] of [['ab', 'a long password'], ['a b c', 'a long password'], ['x'.repeat(25), 'a long password'], ['../evil', 'a long password'], ['good-name', 'short']]) {
      expect((await new Client(base).signup(user, pw)).status, user).toBe(400)
    }
    expect((await new Client(base).signup('Admin')).data.error).toMatch(/reserved/)
    const r = await c.signup('Player_One')
    expect(r.status).toBe(200)
    expect(r.data.user).toBe('player_one')
    expect(r.data.emailAddress).toBe('player_one@example.test')
    expect(c.setCookie).toMatch(/HttpOnly; SameSite=Lax/)
    expect(c.setCookie).not.toMatch(/Secure/)
    expect((await c.me()).data.user).toBe('player_one') // signed in once the link is followed
    expect((await new Client(base).signup('PLAYER_ONE')).status).toBe(409)
    // names, passwords and codes are taken in NFKC form: full-width letters are the same name
    expect((await new Client(base).signup('\uff30\uff4c\uff41\uff59\uff45\uff52_one')).status).toBe(409)
    // the password's length is counted in the form that is hashed: five ligatures 'ﬀ' are ten letters
    expect((await new Client(base).signup('ligatures', '\ufb00'.repeat(5))).status).toBe(200)
    // only hashes on disk
    const acc = readFileSync(join(app.accounts.usersDir, 'player_one', 'account.json'), 'utf8')
    expect(acc).not.toContain('a long password')
    expect(JSON.parse(acc)).not.toHaveProperty('recovery') // no recovery codes since IMP-111
  })
  it('needs the custom header and JSON', async () => {
    await start()
    const c = new Client(base)
    expect((await c.req('POST', '/api/v1/signup', { user: 'nohead', password: 'a long password' }, { 'X-GoldBox': '' })).status).toBe(403)
    expect((await c.req('POST', '/api/v1/signup', 'user=x', { 'Content-Type': 'application/x-www-form-urlencoded' })).status).toBe(415)
    expect((await c.req('POST', '/api/v1/signup', JSON.stringify({ user: 'big', password: 'x'.repeat(10_000) }))).status).toBe(413)
  })
  it('is closed with SIGNUP=off', async () => {
    await start({ signup: 'off' })
    expect((await new Client(base).req('GET', '/api/v1/config')).data.signup).toBe('off')
    expect((await new Client(base).signup('someone')).status).toBe(403)
  })
  it('takes single-use, expiring invite codes with SIGNUP=invite', async () => {
    await start({ signup: 'invite' })
    expect((await new Client(base).signup('noinvite')).status).toBe(403)
    expect((await new Client(base).signup('badinvite', 'a long password', { invite: 'AAAA-BBBB-CCCC-DDDD-EEEE' })).status).toBe(403)
    const { code } = await app.accounts.createInvite(7)
    expect((await new Client(base).signup('invited', 'a long password', { invite: code.toLowerCase() })).status).toBe(200)
    expect((await new Client(base).signup('second', 'a long password', { invite: code })).status).toBe(403)
    const old = await app.accounts.createInvite(-1)
    expect((await new Client(base).signup('late', 'a long password', { invite: old.code })).status).toBe(403)
  })
  it('limits sign-ups per address', async () => {
    await start()
    const c = new Client(base)
    for (let i = 0; i < 5; i++) expect((await c.signup(`spam${i}`)).status).toBe(200)
    const r = await c.signup('spam5')
    expect(r.status).toBe(429)
    expect(r.headers.get('retry-after')).toMatch(/^\d+$/)
    const other = new Client(base) // another address
    expect((await other.signup('fine')).status).toBe(200)
  })
  it('stops at MAX_USERS', async () => {
    await start({ maxUsers: 2 })
    expect((await new Client(base).signup('one')).status).toBe(200)
    expect((await new Client(base).signup('two')).status).toBe(200)
    expect((await new Client(base).signup('three')).status).toBe(503)
  })
})

describe('server: sign-in, sessions and passwords', () => {
  beforeEach(() => start())
  it('does not tell unknown names from wrong passwords, and limits attempts', async () => {
    await new Client(base).signup('alice')
    const c = new Client(base)
    const unknown = await c.login('nobody')
    const wrong = await c.login('alice', 'not the password')
    expect(unknown.status).toBe(401)
    expect(wrong.status).toBe(401)
    expect(unknown.data).toEqual(wrong.data)
    for (let i = 0; i < 9; i++) await new Client(base).login('alice', 'still wrong!!')
    const blocked = await new Client(base).login('alice')
    expect(blocked.status).toBe(429) // per account, from any address
    expect((await c.me()).data.user).toBeNull()
  })
  it('limits failures per address', async () => {
    const c = new Client(base)
    for (let i = 0; i < 20; i++) await c.login(`user${i}`, 'wrong password')
    expect((await c.login('user99', 'wrong password')).status).toBe(429)
  })
  it('signs in and out, with a fresh session id each time', async () => {
    const a = new Client(base)
    await a.signup('bobby')
    const first = a.cookie
    expect((await a.login('BOBBY')).status).toBe(200)
    expect(a.cookie).not.toBe(first)
    const stale = new Client(base); stale.cookie = first
    expect((await stale.me()).data.user).toBeNull() // the old id ended
    expect((await a.req('POST', '/api/v1/logout', {})).status).toBe(200)
    expect(a.cookie).toBe('')
    const reuse = new Client(base); reuse.cookie = (await (async () => { const b = new Client(base); await b.login('bobby'); return b.cookie })())
    expect((await reuse.me()).data.user).toBe('bobby')
  })
  it('changes the password and signs out everywhere else', async () => {
    const a = new Client(base), b = new Client(base)
    await a.signup('carol')
    await b.login('carol')
    expect((await a.req('POST', '/api/v1/password', { password: 'wrong one!!', newPassword: 'another long one' })).status).toBe(403)
    expect((await a.req('POST', '/api/v1/password', { password: 'a long password', newPassword: 'short' })).status).toBe(400)
    const r = await a.req('POST', '/api/v1/password', { password: 'a long password', newPassword: 'another long one' })
    expect(r.status).toBe(200)
    expect((await a.me()).data.user).toBe('carol')
    expect((await b.me()).data.user).toBeNull()
    expect(readdirSync(app.accounts.sessionsDir)).toHaveLength(1) // only the new one
    expect((await new Client(base).login('carol')).status).toBe(401)
    expect((await new Client(base).login('carol', 'another long one')).status).toBe(200)
  })
  it('recovers an account made before email with its recovery code, once', async () => {
    // an account from before IMP-111: no address, a recovery code
    await app.accounts.create('dave', 'a long password')
    const recoveryCode = (await app.accounts.newRecovery('dave'))!
    const a = new Client(base)
    await a.login('dave')
    const r0 = new Client(base)
    expect((await r0.req('POST', '/api/v1/recover', { user: 'dave', code: 'AAAA-BBBB-CCCC-DDDD-EEEE', newPassword: 'a new long password' })).status).toBe(401)
    const r = await r0.req('POST', '/api/v1/recover', { user: 'Dave', code: recoveryCode.toLowerCase(), newPassword: 'a new long password' })
    expect(r.status).toBe(200)
    expect(r.data.recoveryCode).not.toBe(recoveryCode)
    expect((await r0.me()).data.user).toBe('dave')
    expect((await r0.me()).data.emailAddress).toBeNull() // asked to add one
    expect((await a.me()).data.user).toBeNull() // the other session ended
    expect((await new Client(base).login('dave', 'a new long password')).status).toBe(200)
    expect((await new Client(base).req('POST', '/api/v1/recover', { user: 'dave', code: recoveryCode, newPassword: 'yet another password' })).status).toBe(401)
    // no new codes on request any more
    expect((await r0.req('POST', '/api/v1/recovery-code', { password: 'a new long password' })).status).toBe(404)
  })
  it('limits recovery attempts', async () => {
    await new Client(base).signup('erin')
    for (let i = 0; i < 5; i++) await new Client(base).req('POST', '/api/v1/recover', { user: 'erin', code: 'AAAA-BBBB-CCCC-DDDD-EEEE', newPassword: 'a new long password' })
    expect((await new Client(base).req('POST', '/api/v1/recover', { user: 'erin', code: 'AAAA-BBBB-CCCC-DDDD-EEEE', newPassword: 'a new long password' })).status).toBe(429)
  })
  it('locks a disabled account out and ends its sessions', async () => {
    const a = new Client(base)
    await a.signup('frank')
    await app.accounts.setDisabled('frank', true)
    expect((await a.me()).data.user).toBeNull()
    expect((await new Client(base).login('frank')).status).toBe(403)
    expect((await new Client(base).login('frank', 'wrong password!')).status).toBe(401) // locked only shows with the password
    await app.accounts.setDisabled('frank', false)
    expect((await new Client(base).login('frank')).status).toBe(200)
  })
})

describe('server: data', () => {
  beforeEach(() => start())
  it('needs a session, the header, and keeps users apart', async () => {
    const a = new Client(base), b = new Client(base)
    expect((await a.get('por', 'saves', 'A')).status).toBe(401)
    await a.signup('ann'); await b.signup('ben')
    expect((await a.put('por', 'saves', 'A', 0, [{ name: 'SAVGAMA.DAT', data: bytes(10) }], { label: 'mine' })).status).toBe(200)
    const noHeader = await a.req('PUT', '/api/v1/games/por/saves/B', { base: 0, meta: {}, files: [] }, { 'X-GoldBox': '' })
    expect(noHeader.status).toBe(403)
    expect((await b.get('por', 'saves', 'A')).status).toBe(404)
    expect((await b.req('GET', '/api/v1/games/por')).data.records).toEqual([])
    expect((await a.req('GET', '/api/v1/games/por')).data.records).toEqual([expect.objectContaining({ kind: 'saves', id: 'A', meta: { label: 'mine' } })])
    expect((await b.req('DELETE', '/api/v1/games/por/saves/A?base=0')).status).toBe(200) // nothing of b's to delete
    expect((await a.get('por', 'saves', 'A')).status).toBe(200)
  })
  it('refuses bad games, kinds, ids and file names', async () => {
    const a = new Client(base)
    await a.signup('gina')
    const bad = [
      ['..', 'saves', 'A'], ['%2e%2e', 'saves', 'A'], ['POR', 'saves', 'A'], ['por', 'x', 'A'], ['por', 'saves', 'K'],
      ['por', 'saves', '../A'], ['por', 'characters', 'A/B'], ['por', 'characters', '..'], ['por', 'characters', 'TOOLONGNAME'],
      ['por', 'characters', 'lower'], ['por', 'docs', 'other'], ['por', 'docs', 'journal'], ['por', 'conflicts', 'UPPER'],
    ]
    for (const [g, k, id] of bad) expect([400, 404], `${g}/${k}/${id}`).toContain((await a.put(g, k, id, 0)).status)
    for (const name of ['../X.DAT', 'A/B.DAT', 'NOEXT', 'TOOLONGNAME.DAT', 'X.DATA', 'lower.dat', '.HIDDEN']) {
      expect((await a.put('por', 'saves', 'A', 0, [{ name, data: bytes(1) }])).status, name).toBe(400)
    }
    expect((await a.put('por', 'saves', 'A', 0, [{ name: 'A.DAT', data: bytes(1) }, { name: 'A.DAT', data: bytes(1) }])).status).toBe(400)
    expect((await a.req('PUT', '/api/v1/games/por/saves/A', { base: 0, meta: {}, files: [{ name: 'A.DAT', data: 'not base64!' }] })).status).toBe(400)
    expect((await a.req('PUT', '/api/v1/games/por/docs/party', { base: 0, meta: {}, files: [{ name: 'A.DAT', data: 'AA==' }] })).status).toBe(400)
    expect((await a.req('PUT', '/api/v1/games/por/saves/A', { base: -1, meta: {}, files: [] })).status).toBe(400)
    expect((await a.req('PUT', '/api/v1/games/por/saves/A', { base: 0, meta: { x: 'y'.repeat(20_000) }, files: [] })).status).toBe(400)
    // the metadata limit is in bytes: 6 000 three-byte characters are over it
    expect((await a.req('PUT', '/api/v1/games/por/saves/A', { base: 0, meta: { x: '\u20ac'.repeat(6000) }, files: [] })).status).toBe(400)
    // nothing was written anywhere
    expect(readdirSync(join(app.accounts.usersDir, 'gina'))).toEqual(['account.json'])
    expect(readdirSync(app.accounts.dataDir).sort()).toEqual(['emails', 'invites', 'links', 'sessions', 'users'])
  })
  it('accepts a stem with the punctuation DOS names allow', async () => {
    const a = new Client(base)
    await a.signup('hank')
    const r = await a.put('por', 'characters', "O'BRI-#1", 0, [{ name: "O'BRI-#1.CHA", data: bytes(20) }])
    expect(r.status).toBe(200)
    expect([...(await a.get('por', 'characters', "O'BRI-#1")).data.files[0].data].length).toBeGreaterThan(0)
  })
  it('stores records byte for byte under their own names, with versions for conflicts', async () => {
    const a = new Client(base)
    await a.signup('iris')
    const files = [{ name: 'SAVGAMB.DAT', data: bytes(3000, 2) }, { name: 'CHRDATB1.SAV', data: bytes(285, 3) }, { name: 'CHRDATB1.ITM', data: new Uint8Array(0) }, { name: 'SAVGAMB.GBR', data: new TextEncoder().encode('{"x":1}') }]
    const r1 = await a.put('coab', 'saves', 'B', 0, files, { label: 'slot B', modifiedAt: 5 })
    expect(r1.status).toBe(200)
    const v1 = r1.data.updatedAt
    const dir = join(app.accounts.usersDir, 'iris', 'coab', 'saves', `B@${v1}`)
    for (const f of files) expect(new Uint8Array(readFileSync(join(dir, f.name)))).toEqual(f.data)
    const back = (await a.get('coab', 'saves', 'B')).data
    expect(back.files.map((f: { name: string; data: string }) => [f.name, Buffer.from(f.data, 'base64').equals(Buffer.from(files.find((x) => x.name === f.name)!.data))])).toEqual(files.map((f) => [f.name, true]))
    expect(back.meta).toEqual({ label: 'slot B', modifiedAt: 5 })
    // a writer that has not seen v1 is refused and told the current version
    const stale = await a.put('coab', 'saves', 'B', 0, files)
    expect(stale.status).toBe(409)
    expect(stale.data.updatedAt).toBe(v1)
    const r2 = await a.put('coab', 'saves', 'B', v1, files.slice(0, 1), { label: 'again' })
    expect(r2.status).toBe(200)
    expect(r2.data.updatedAt).toBeGreaterThan(v1)
    expect(existsSync(dir)).toBe(false) // the old version is gone
    expect((await a.req('DELETE', `/api/v1/games/coab/saves/B?base=${v1}`)).status).toBe(409)
    expect((await a.req('DELETE', `/api/v1/games/coab/saves/B?base=${r2.data.updatedAt}`)).status).toBe(200)
    expect((await a.get('coab', 'saves', 'B')).status).toBe(404)
    // documents are small JSON beside the folders
    expect((await a.put('coab', 'docs', 'party', 0, [], { stems: ['CHRDATA1'] })).status).toBe(200)
    expect(JSON.parse(readFileSync(join(app.accounts.usersDir, 'iris', 'coab', 'party.json'), 'utf8')).meta).toEqual({ stems: ['CHRDATA1'] })
  })
  it('keeps a game-folder file (the SotSB vault) as a record of its own, in the export too', async () => {
    const a = new Client(base)
    await a.signup('ivan')
    const vault = { name: 'VAULT.DAT', data: bytes(0x1c + 67 * 3, 4) }
    const r = await a.put('sotsb', 'folder', 'VAULT', 0, [vault])
    expect(r.status).toBe(200)
    expect(new Uint8Array(readFileSync(join(app.accounts.usersDir, 'ivan', 'sotsb', 'folder', `VAULT@${r.data.updatedAt}`, 'VAULT.DAT')))).toEqual(vault.data)
    const back = (await a.get('sotsb', 'folder', 'VAULT')).data
    expect(Buffer.from(back.files[0].data, 'base64').equals(Buffer.from(vault.data))).toBe(true)
    // ids and file names follow the DOS rules as everywhere else
    expect((await a.put('sotsb', 'folder', 'VAULT.DAT', 0, [vault])).status).toBe(400)
    expect((await a.put('sotsb', 'folder', 'vault', 0, [vault])).status).toBe(400)
    expect((await a.put('sotsb', 'folder', 'VAULT', r.data.updatedAt, [{ name: '../VAULT.DAT', data: vault.data }])).status).toBe(400)
    const names = (await unzip((await a.req('GET', '/api/v1/export')).data)).map((f) => f.name)
    expect(names).toContain('sotsb/folder/VAULT/VAULT.DAT')
  })
  it('enforces the storage quota with a clear error, counting replaced records once', async () => {
    await app.close()
    await start({ quota: 10_000 })
    const a = new Client(base)
    await a.signup('jack')
    const r1 = await a.put('por', 'saves', 'A', 0, [{ name: 'A.DAT', data: bytes(6000) }])
    expect(r1.status).toBe(200)
    const r2 = await a.put('por', 'saves', 'A', r1.data.updatedAt, [{ name: 'A.DAT', data: bytes(7000) }])
    expect(r2.status).toBe(200) // replacing frees the old copy
    const over = await a.put('por', 'saves', 'B', 0, [{ name: 'B.DAT', data: bytes(5000) }])
    expect(over.status).toBe(507)
    expect(over.data.error).toMatch(/quota/)
    expect((await a.me()).data.used).toBeGreaterThan(7000)
  })
  it('limits the size of a request', async () => {
    const a = new Client(base)
    await a.signup('kate')
    expect((await a.put('por', 'saves', 'A', 0, [{ name: 'A.DAT', data: new Uint8Array(1024 * 1024 + 1) }])).status).toBe(413)
  })
  it('serialises concurrent writes to one record: exactly one wins', async () => {
    const a = new Client(base)
    await a.signup('liam')
    const rs = await Promise.all([1, 2, 3, 4, 5].map((n) => a.put('por', 'saves', 'C', 0, [{ name: 'C.DAT', data: bytes(500, n) }])))
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1)
    expect(rs.filter((r) => r.status === 409)).toHaveLength(4)
    expect(readdirSync(join(app.accounts.usersDir, 'liam', 'por', 'saves')).filter((n) => n.startsWith('C@'))).toHaveLength(1)
  })
  it('exports everything as a ZIP in the original formats', async () => {
    const a = new Client(base)
    await a.signup('mona')
    await a.put('por', 'saves', 'A', 0, [{ name: 'SAVGAMA.DAT', data: bytes(100) }], { label: 'x' })
    await a.put('por', 'characters', 'ALIAS', 0, [{ name: 'ALIAS.CHA', data: bytes(285) }])
    await a.put('por', 'docs', 'settings', 0, [], { values: { 'poolrad.sound': 'off' } })
    const r = await a.req('GET', '/api/v1/export')
    expect(r.headers.get('content-type')).toBe('application/zip')
    expect(r.headers.get('content-disposition')).toMatch(/attachment; filename="goldbox-rerolled-mona-/)
    const files = await unzip(r.data)
    const names = files.map((f) => f.name)
    expect(names).toEqual(expect.arrayContaining(['README.txt', 'por/saves/A/SAVGAMA.DAT', 'por/saves/A/record.json', 'por/characters/ALIAS/ALIAS.CHA', 'por/settings.json']))
    expect(files.find((f) => f.name === 'por/characters/ALIAS/ALIAS.CHA')!.data).toEqual(bytes(285))
    expect((await new Client(base).req('GET', '/api/v1/export')).status).toBe(401)
  })
  it('deletes an account and all its data with the password', async () => {
    const a = new Client(base)
    await a.signup('nina')
    await a.put('por', 'saves', 'A', 0, [{ name: 'SAVGAMA.DAT', data: bytes(100) }])
    expect((await a.req('POST', '/api/v1/delete-account', { password: 'wrong password' })).status).toBe(403)
    expect((await a.req('POST', '/api/v1/delete-account', { password: 'a long password' })).status).toBe(200)
    expect(existsSync(join(app.accounts.usersDir, 'nina'))).toBe(false)
    expect(readdirSync(app.accounts.usersDir)).toEqual([])
    expect(readdirSync(app.accounts.sessionsDir)).toEqual([]) // its sessions too
    expect((await a.me()).data.user).toBeNull()
    const again = new Client(base)
    expect((await again.signup('nina')).status).toBe(200) // the name is free again
    expect((await again.get('por', 'saves', 'A')).status).toBe(404)
    // a write that finds its account gone (deleted while it ran) is signed out, never recreates it
    const r = await app.storage.put('ghost', 'por', 'saves', 'A', 0, {}, [])
    expect(r).toEqual({ ok: false, reason: 'gone' })
    expect(existsSync(join(app.accounts.usersDir, 'ghost'))).toBe(false)
  })
})

const dir = process.env.POOLRAD ?? ''
describe.skipIf(!dir || !existsSync(join(dir, 'SAVGAMA.DAT')))('server: a real saved game', () => {
  it('keeps SAVGAMA.DAT and the CHRDAT files byte for byte, ready for DOSBox', async () => {
    await start()
    const a = new Client(base)
    await a.signup('olga')
    const dat = new Uint8Array(readFileSync(join(dir, 'SAVGAMA.DAT')))
    const files = [{ name: 'SAVGAMA.DAT', data: dat }]
    for (const s of parseSave(dat).party) for (const ext of ['SAV', 'ITM', 'SPC']) {
      const p = join(dir, `${s}.${ext}`)
      if (existsSync(p)) files.push({ name: `${s}.${ext}`, data: new Uint8Array(readFileSync(p)) })
    }
    const r = await a.put('por', 'saves', 'A', 0, files, { label: 'shipped' })
    const onDisk = join(app.accounts.usersDir, 'olga', 'por', 'saves', `A@${r.data.updatedAt}`)
    for (const f of files) expect(Buffer.compare(readFileSync(join(onDisk, f.name)), Buffer.from(f.data)), f.name).toBe(0)
  })
})

describe('server: email addresses and links (IMP-111)', () => {
  beforeEach(() => start())
  it('makes the account only when the emailed link is followed, once', async () => {
    const c = new Client(base)
    const r = await c.req('POST', '/api/v1/signup', { user: 'Frank', email: ' Frank@Example.test ', password: 'a long password' })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ pending: true, email: 'Frank@Example.test' })
    expect(await app.accounts.get('frank')).toBeNull() // nothing yet
    expect((await c.me()).data.user).toBeNull()
    expect(outbox).toHaveLength(1)
    expect(outbox[0].subject).toMatch(/confirm your account/)
    expect(outbox[0].text).toContain('https://play.example.test/#confirm=') // PUBLIC_URL, the token in the fragment
    const token = lastLink('frank@example.test', 'confirm')!
    expect(readFileSync(join(app.accounts.linksDir, readdirSync(app.accounts.linksDir)[0]), 'utf8')).not.toContain(token) // only its hash is kept
    const ok = await c.req('POST', '/api/v1/confirm', { token })
    expect(ok.status).toBe(200)
    expect(ok.data).toEqual({ user: 'frank', emailAddress: 'Frank@Example.test', made: true })
    expect((await c.me()).data).toMatchObject({ user: 'frank', emailAddress: 'Frank@Example.test' })
    expect((await new Client(base).req('POST', '/api/v1/confirm', { token })).status).toBe(410) // single use
    expect((await new Client(base).req('POST', '/api/v1/confirm', { token: 'x'.repeat(43) })).status).toBe(410)
  })
  it('lets a link expire', async () => {
    await new Client(base).req('POST', '/api/v1/signup', { user: 'late', email: 'late@example.test', password: 'a long password' })
    const f = join(app.accounts.linksDir, readdirSync(app.accounts.linksDir)[0])
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), expires: Date.now() - 1 }))
    expect((await new Client(base).req('POST', '/api/v1/confirm', { token: lastLink('late@example.test', 'confirm') })).status).toBe(410)
    expect(await app.accounts.get('late')).toBeNull()
  })
  it('keeps a waiting name for its address, and a new request replaces the old link', async () => {
    const ask = (email: string) => new Client(base).req('POST', '/api/v1/signup', { user: 'grace', email, password: 'a long password' })
    expect((await ask('grace@example.test')).status).toBe(200)
    expect((await ask('someone.else@example.test')).status).toBe(409)
    const first = lastLink('grace@example.test', 'confirm')
    expect((await ask('GRACE@example.test')).status).toBe(200) // the same address asks again
    expect((await new Client(base).req('POST', '/api/v1/confirm', { token: first })).status).toBe(410)
    expect((await new Client(base).req('POST', '/api/v1/confirm', { token: lastLink('grace@example.test', 'confirm') })).status).toBe(200)
  })
  it('does not tell a sign-up that an address has an account; its owner is told instead', async () => {
    await new Client(base).signup('heidi', 'a long password', { email: 'heidi@example.test' })
    outbox = []
    const r = await new Client(base).req('POST', '/api/v1/signup', { user: 'heidi2', email: 'Heidi@Example.test', password: 'a long password' })
    expect(r.status).toBe(200)
    expect(r.data).toEqual({ pending: true, email: 'Heidi@Example.test' })
    expect(outbox).toHaveLength(1)
    expect(outbox[0].subject).toMatch(/already have an account/)
    expect(outbox[0].text).toContain('heidi')
    expect(outbox[0].text).not.toContain('#confirm=')
    expect(await app.accounts.get('heidi2')).toBeNull()
  })
  it('asks for an address, and refuses when the email cannot be sent', async () => {
    expect((await new Client(base).req('POST', '/api/v1/signup', { user: 'ivan', password: 'a long password' })).data.error).toMatch(/email address is needed/)
    expect((await new Client(base).req('POST', '/api/v1/signup', { user: 'ivan', email: 'not an address', password: 'a long password' })).status).toBe(400)
    mailWorks = false
    expect((await new Client(base).req('POST', '/api/v1/signup', { user: 'ivan', email: 'ivan@example.test', password: 'a long password' })).status).toBe(503)
    expect(readdirSync(app.accounts.linksDir)).toHaveLength(0) // no link left waiting
  })
  it('resets a forgotten password by an emailed link, once, without telling which addresses exist', async () => {
    const a = new Client(base)
    await a.signup('judy', 'a long password', { email: 'judy@example.test' })
    outbox = []
    const unknown = await new Client(base).req('POST', '/api/v1/forgot', { email: 'nobody@example.test' })
    const known = await new Client(base).req('POST', '/api/v1/forgot', { email: 'JUDY@example.test' })
    expect(unknown.status).toBe(200)
    expect(unknown.data).toEqual(known.data)
    expect(outbox).toHaveLength(1)
    expect(outbox[0].to).toBe('judy@example.test') // the account's own address, as confirmed
    expect(outbox[0].text).toContain('https://play.example.test/#reset=')
    const token = lastLink('judy@example.test', 'reset')!
    const b = new Client(base)
    expect((await b.req('POST', '/api/v1/reset', { token, newPassword: 'short' })).status).toBe(400)
    const r = await b.req('POST', '/api/v1/reset', { token, newPassword: 'a brand new password' })
    expect(r.status).toBe(200)
    expect((await b.me()).data.user).toBe('judy')
    expect((await a.me()).data.user).toBeNull() // signed out everywhere else
    expect((await new Client(base).login('judy', 'a brand new password')).status).toBe(200)
    expect((await new Client(base).req('POST', '/api/v1/reset', { token, newPassword: 'yet another password' })).status).toBe(410)
  })
  it('lets a reset link die when the password changes another way', async () => {
    const a = new Client(base)
    await a.signup('kate', 'a long password', { email: 'kate@example.test' })
    await new Client(base).req('POST', '/api/v1/forgot', { email: 'kate@example.test' })
    await a.req('POST', '/api/v1/password', { password: 'a long password', newPassword: 'changed by hand' })
    expect((await new Client(base).req('POST', '/api/v1/reset', { token: lastLink('kate@example.test', 'reset'), newPassword: 'from the old link' })).status).toBe(410)
  })
  it('sends one address at most three emails an hour', async () => {
    await new Client(base).signup('liam', 'a long password', { email: 'liam@example.test' })
    outbox = []
    for (let i = 0; i < 5; i++) expect((await new Client(base).req('POST', '/api/v1/forgot', { email: 'liam@example.test' })).status).toBe(200)
    expect(outbox).toHaveLength(2) // the confirmation was the first of the three
  })
  it('adds or changes an address by a confirmed link, and drops the old recovery code', async () => {
    await app.accounts.create('mona', 'a long password')
    const code = (await app.accounts.newRecovery('mona'))!
    await new Client(base).signup('nina', 'a long password', { email: 'nina@example.test' })
    const c = new Client(base)
    await c.login('mona')
    expect((await c.req('POST', '/api/v1/email', { email: 'mona@example.test', password: 'wrong password!' })).status).toBe(403)
    expect((await c.req('POST', '/api/v1/email', { email: 'nina@example.test', password: 'a long password' })).status).toBe(409)
    const r = await c.req('POST', '/api/v1/email', { email: 'mona@example.test', password: 'a long password' })
    expect(r.data).toEqual({ sent: true, email: 'mona@example.test' })
    expect((await c.me()).data.emailAddress).toBeNull() // not until the link is followed
    expect((await new Client(base).req('POST', '/api/v1/confirm', { token: lastLink('mona@example.test', 'confirm') })).data).toEqual({ user: 'mona', emailAddress: 'mona@example.test' })
    expect((await c.me()).data.emailAddress).toBe('mona@example.test')
    expect((await new Client(base).req('POST', '/api/v1/recover', { user: 'mona', code, newPassword: 'a new long password' })).status).toBe(401)
    // a second change frees the first address
    await c.req('POST', '/api/v1/email', { email: 'mona2@example.test', password: 'a long password' })
    await new Client(base).req('POST', '/api/v1/confirm', { token: lastLink('mona2@example.test', 'confirm') })
    expect((await app.accounts.emailOwner('mona@example.test'))).toBeNull()
    expect((await app.accounts.emailOwner('MONA2@example.test'))?.name).toBe('mona')
    // deleting the account frees its address too
    await c.req('POST', '/api/v1/delete-account', { password: 'a long password' })
    expect((await app.accounts.emailOwner('mona2@example.test'))).toBeNull()
  })
})

describe('Postmark and the email settings (IMP-111)', () => {
  it('posts plain text to Postmark with the server token, untracked, and reports a refusal as false', async () => {
    const { postmarkMailer } = await import('../../server/mail.ts')
    const calls: { url: string; init: RequestInit }[] = []
    let answer = new Response('{"ErrorCode":0,"Message":"OK"}', { status: 200 })
    const send = postmarkMailer('tok-123', 'GoldBox Rerolled <noreply@example.test>', 'outbound',
      (async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer }) as unknown as typeof fetch)
    expect(await send({ to: 'a@example.test', subject: 'Hi', text: 'Body' })).toBe(true)
    expect(calls[0].url).toBe('https://api.postmarkapp.com/email')
    expect((calls[0].init.headers as Record<string, string>)['X-Postmark-Server-Token']).toBe('tok-123')
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ From: 'GoldBox Rerolled <noreply@example.test>', To: 'a@example.test', Subject: 'Hi', TextBody: 'Body',
      MessageStream: 'outbound', TrackOpens: false, TrackLinks: 'None' })
    answer = new Response('{"ErrorCode":406,"Message":"Inactive recipient"}', { status: 422 })
    const errors: string[] = []
    const orig = console.error
    console.error = (m: string) => { errors.push(m) }
    try { expect(await send({ to: 'b@example.test', subject: 'Hi', text: 'Body' })).toBe(false) } finally { console.error = orig }
    expect(errors[0]).toMatch(/406/)
    expect(errors[0]).not.toContain('b@example.test') // the log never holds an address
  })
  it('needs PUBLIC_URL (https) and EMAIL_FROM with a Postmark token, and never takes links from a request', async () => {
    const { loadConfig } = await import('../../server/config.ts')
    expect(loadConfig({}).publicUrl).toBe('http://localhost:8080/')
    expect(loadConfig({ PUBLIC_URL: 'https://goldboxrerolled.games' }).publicUrl).toBe('https://goldboxrerolled.games/')
    expect(() => loadConfig({ POSTMARK_API_KEY: 'x', EMAIL_FROM: 'a@b.c' })).toThrow(/PUBLIC_URL/)
    expect(() => loadConfig({ POSTMARK_API_KEY: 'x', PUBLIC_URL: 'https://x.test' })).toThrow(/EMAIL_FROM/)
    expect(() => loadConfig({ POSTMARK_API_KEY: 'x', EMAIL_FROM: 'a@b.c', PUBLIC_URL: 'http://x.test' })).toThrow(/https/)
    expect(loadConfig({ POSTMARK_API_KEY: 'x', EMAIL_FROM: 'a@b.c', PUBLIC_URL: 'https://x.test/play?q=1#h' }).publicUrl).toBe('https://x.test/play/')
  })
})

describe('admin CLI', () => {
  const run = (dataDir: string, args: string[], input = '') =>
    spawnSync(process.execPath, [join(import.meta.dirname, '..', '..', 'server', 'admin.ts'), ...args], { env: { ...process.env, DATA_DIR: dataDir }, input, encoding: 'utf8' })
  it('adds, lists, locks, resets, invites, prunes and removes', async () => {
    const d = temp()
    const add = run(d, ['add-user', 'Tristan'], 'a long password\n')
    expect(add.status, add.stderr).toBe(0)
    expect(add.stdout).toMatch(/Created tristan \(no email address/)
    expect(run(d, ['add-user', 'withmail', '--email', 'Me@Example.test'], 'a long password\n').stdout).toMatch(/Created withmail with Me@Example.test/)
    expect(run(d, ['add-user', 'samemail', '--email', 'me@example.test'], 'a long password\n').stderr).toMatch(/belongs to another account/)
    expect(run(d, ['set-email', 'tristan', 'tristan@example.test']).stdout).toMatch(/now tristan@example.test/)
    expect(run(d, ['list-users']).stdout).toMatch(/^withmail .*Me@Example.test$/m)
    run(d, ['remove-user', 'withmail', '--yes'])
    expect(run(d, ['add-user', 'shorty'], 'short\n').status).toBe(1)
    expect(run(d, ['list-users']).stdout).toMatch(/^tristan /m)
    await start({ dataDir: d })
    const c = new Client(base)
    expect((await c.login('tristan')).status).toBe(200)
    expect(run(d, ['disable-user', 'tristan']).status).toBe(0)
    expect((await c.me()).data.user).toBeNull()
    expect((await new Client(base).login('tristan')).status).toBe(403)
    expect(run(d, ['list-users']).stdout).toMatch(/LOCKED/)
    run(d, ['enable-user', 'tristan'])
    expect(run(d, ['reset-password', 'tristan'], 'another long one\n').stdout).toMatch(/signed out everywhere/)
    expect((await new Client(base).login('tristan', 'another long one')).status).toBe(200)
    const inv = run(d, ['create-invite', '--days', '2'])
    expect(inv.stdout).toMatch(/Invite code .*: ([0-9A-Z]{4}-){4}[0-9A-Z]{4}/)
    expect(run(d, ['stats']).stdout).toMatch(/accounts\s+1 .*\n.*sessions\s+\d+ stored\n.*invites\s+1 open/)
    expect(run(d, ['prune']).stdout).toMatch(/Deleted \d+ expired sessions, 0 expired invites and 0 expired email links/)
    expect(run(d, ['remove-user', 'tristan']).stdout).toMatch(/Not deleted/)
    expect(run(d, ['remove-user', 'tristan', '--yes']).stdout).toMatch(/deleted/)
    expect(existsSync(join(d, 'users', 'tristan'))).toBe(false)
    expect(run(d, ['bogus']).status).toBe(2)
  }, 30_000) // a dozen CLI processes, each a node start: slow when the machine is busy
})

describe('session renewal (accounts-and-sync §3.3)', () => {
  it('renews the session once a day of use has passed and says so, so the cookie can be sent again', async () => {
    const { Accounts } = await import('../../server/accounts.ts')
    const dir = mkdtempSync(join(tmpdir(), 'gbr-renew-'))
    try {
      const ttl = 30 * 24 * 3600 * 1000
      const a = new Accounts(dir, { scryptN: 1 << 10, sessionTtl: ttl, maxUsers: 10 })
      await a.init()
      const made = await a.create('renewer', 'a long enough password')
      expect(made.ok).toBe(true)
      const token = await a.createSession((await a.get('renewer'))!)
      let renewed = 0
      expect(await a.session(token, () => renewed++)).not.toBeNull()
      expect(renewed).toBe(0) // fresh: no renewal yet
      const realNow = Date.now
      Date.now = () => realNow() + 2 * 24 * 3600 * 1000 // two days of use later
      try {
        expect(await a.session(token, () => renewed++)).not.toBeNull()
        expect(renewed).toBe(1)
        expect(await a.session(token, () => renewed++)).not.toBeNull()
        expect(renewed).toBe(1) // at most once a day
      } finally {
        Date.now = realNow
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
