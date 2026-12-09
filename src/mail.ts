import PostalMime, { type Address, addressParser, decodeWords, type Header } from 'postal-mime'

// Results of the receiving server's checks, as Cloudflare recorded them
export interface Auth {
    spfMailFrom?: string
    dkim: string[]
    dmarc?: string
}

export interface Mail {
    envelopeFrom: string
    // The address this mail was delivered to, which tells catch-all aliases apart
    to: string
    from: string
    fromName: string
    subject: string
    date: string
    body: string
    bodyType: 'text/plain' | 'text/html'
    bodyTruncated?: boolean
    attachments: string[]
    auth: Auth | null
}

const CLOUDFLARE = 'mx.cloudflare.net'
// Cloudflare's own field is short; a long one is not Cloudflare's and is not worth scanning
const MAX_AUTH_FIELD = 8192

export async function readMail(raw: ReadableStream<Uint8Array> | Uint8Array | string, envelope: { from: string; to: string }): Promise<Mail> {
    const email = await PostalMime.parse(raw)
    const from = mailbox(email.from)
    const text = email.text?.trim()
    return {
        envelopeFrom: envelope.from,
        to: envelope.to,
        from: from.address,
        fromName: from.name,
        subject: email.subject ?? '',
        date: email.date ?? '',
        body: text || email.html || '',
        bodyType: !text && email.html ? 'text/html' : 'text/plain',
        attachments: email.attachments.flatMap((attachment) => (attachment.filename === null ? [] : [attachment.filename])),
        auth: cloudflareAuth(email.headers),
    }
}

export function senderDomain(address: string): string {
    const at = address.lastIndexOf('@')
    return at === -1 ? '' : address.slice(at + 1).toLowerCase()
}

export function readHeaderMetadata(headers: Headers): Pick<Mail, 'from' | 'subject'> {
    return {
        from: addressParser(headers.get('from') ?? '', { flatten: true })[0]?.address ?? '',
        subject: decodeWords(headers.get('subject') ?? ''),
    }
}

function mailbox(address: Address | undefined): { address: string; name: string } {
    const first = address?.group === undefined ? address : address.group[0]
    return { address: first?.address ?? '', name: first?.name ?? '' }
}

// Cloudflare prepends its own Authentication-Results field. Only the first field is read:
// later ones came with the message and say whatever its sender wanted.
function cloudflareAuth(headers: Header[]): Auth | null {
    const field = headers.find((header) => header.key === 'authentication-results')
    if (field === undefined || field.value.length > MAX_AUTH_FIELD) return null

    const [id, ...results] = authTokens(field.value).split(';')
    if (id?.trim().split(/\s+/)[0]?.toLowerCase() !== CLOUDFLARE) return null

    const auth: Auth = { dkim: [] }
    for (const result of results) {
        const match = /^\s*(spf|dkim|dmarc)\s*=\s*([a-z]+)/i.exec(result)
        if (match === null) continue
        const method = match[1]!.toLowerCase()
        const value = match[2]!.toLowerCase()
        if (method === 'dkim') auth.dkim.push(value)
        else if (method === 'dmarc') auth.dmarc ??= value
        else if (/\ssmtp\.mailfrom\s*=/i.test(result)) auth.spfMailFrom ??= value
    }
    return auth
}

// Quoted values and nested comments can themselves contain semicolons and identity names.
function authTokens(field: string): string {
    let tokens = ''
    let depth = 0
    let quoted = false
    for (let i = 0; i < field.length; i++) {
        const char = field[i]!
        if ((quoted || depth > 0) && char === '\\') i++
        else if (depth === 0 && char === '"') {
            quoted = !quoted
            tokens += '"'
        } else if (!quoted && char === '(') {
            depth++
            tokens += ' '
        } else if (depth > 0 && char === ')') depth--
        else if (!quoted && depth === 0) tokens += char
    }
    return tokens
}
