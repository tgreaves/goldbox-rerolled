// Outgoing email (IMP-111; spec/C-port/accounts-and-sync.md §3.7): the sign-up and address-change links
// and password resets. Sent with Postmark's HTTP API when POSTMARK_API_KEY is set; otherwise written to the
// server log, for a LAN or a test machine (whoever reads the log can then follow the link).
// Plain text only: no tracking, no pictures.

export interface Mail { to: string; subject: string; text: string }
/** Sends one message; false when it could not be sent (the caller says so, never why). */
export type Mailer = (m: Mail) => Promise<boolean>

const POSTMARK = 'https://api.postmarkapp.com/email'

export function postmarkMailer(token: string, from: string, stream: string, fetcher: typeof fetch = (...a) => fetch(...a)): Mailer {
  return async (m) => {
    try {
      const r = await fetcher(POSTMARK, {
        method: 'POST',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'X-Postmark-Server-Token': token },
        body: JSON.stringify({ From: from, To: m.to, Subject: m.subject, TextBody: m.text, MessageStream: stream, TrackOpens: false, TrackLinks: 'None' }),
        signal: AbortSignal.timeout(15_000),
      })
      if (r.ok) return true
      // Postmark's own error code and message, never the address or the body
      const body = (await r.json().catch(() => ({}))) as { ErrorCode?: number; Message?: string }
      console.error(`mail: Postmark refused (HTTP ${r.status}, code ${body.ErrorCode ?? '?'}: ${body.Message ?? ''})`)
      return false
    } catch (e) {
      console.error(`mail: Postmark could not be reached (${(e as Error).message})`)
      return false
    }
  }
}

/** No Postmark token: the message goes to the log instead. */
export function logMailer(): Mailer {
  return async (m) => {
    console.log(`mail (not sent: no POSTMARK_API_KEY) to ${m.to}: ${m.subject}\n${m.text.replace(/^/gm, '  | ')}`)
    return true
  }
}

/** A plausible address: one @, a dotted domain, no spaces, at most 254 characters. Kept as typed (trimmed). */
export function normaliseEmail(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 320) return null
  const s = raw.normalize('NFKC').trim()
  if (s.length > 254 || !/^[^\s@"<>(),;:\\[\]]{1,64}@[^\s@"<>(),;:\\[\]]+\.[^\s@"<>(),;:\\[\]]{2,}$/.test(s)) return null
  return s
}

/** The form an address is compared in: lower case throughout. */
export const emailKey = (e: string) => e.toLowerCase()
