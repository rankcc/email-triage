import { decodeHTML } from 'entities'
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
// Skip head metadata individually: HTML permits the head to end without a closing tag.
const HIDDEN = new Set(['style', 'script', 'title', 'template'])
const WHITESPACE = new Set(['\t', '\n', '\f', '\r', ' '])
// Elements a browser starts on a new line and ends a line after
const BLOCKS = new Set([
    'address', 'article', 'aside', 'blockquote', 'center', 'dd', 'div', 'dl', 'dt', 'figcaption', 'figure', 'footer', 'form',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section',
    'table', 'tbody', 'tfoot', 'thead', 'tr', 'ul',
])
// Cells sit side by side, so the text of one would run into the next
const CELLS = new Set(['td', 'th'])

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

export async function visibleHtmlText(html: string): Promise<string> {
    if (/hidden/i.test(html)) {
        // Use HTML closing rules for nested and void elements. If the excerpt
        // cannot be parsed, only the subject can corroborate a verbatim value.
        const rewriter = new HTMLRewriter().on('[hidden]', { element(element) { element.remove() } })
        try {
            html = await rewriter.transform(new Response(html)).text()
        } catch {
            return ''
        }
    }
    return htmlToText(html)
}

// Advance past each tag once so even unclosed markup takes linear time.
export function htmlToText(source: string): string {
    const tagName = /<\/?([a-z][a-z0-9]*)(?=[\t\n\f\r />])/iy
    let text = ''
    let pre = 0
    let space = false
    let breaks = 0
    let endsWithBreak = false
    // Delay layout whitespace until there is text on both sides of it. This
    // leaves literal whitespace inside <pre> out of trimming and collapsing.
    const write = (chunk: string) => {
        if (text !== '' && breaks) text += '\n'.repeat(breaks)
        else if (text !== '' && space && !endsWithBreak) text += ' '
        text += chunk
        endsWithBreak = chunk.endsWith('\n')
        space = false
        breaks = 0
    }
    const show = (html: string) => {
        if (!html) return
        const decoded = decodeHTML(html)
        if (pre > 0) {
            write(decoded.replaceAll(/\r\n?/g, '\n'))
            return
        }
        const chunk = decoded.replaceAll(/[\t\n\f\r \u00a0]+/g, ' ')
        if (chunk.startsWith(' ')) space = true
        const content = chunk.replace(/^ | $/g, '')
        if (content) write(content)
        if (chunk.endsWith(' ')) space = true
    }
    const endLine = () => {
        if (!endsWithBreak) breaks = Math.max(1, breaks)
        space = false
    }
    let i = 0
    while (i < source.length) {
        const lt = source.indexOf('<', i)
        if (lt === -1) {
            show(source.slice(i))
            break
        }
        show(source.slice(i, lt))
        if (source.startsWith('<!--', lt)) {
            const end = source.indexOf('-->', lt + 4)
            if (end === -1) break
            i = end + 3
            continue
        }
        // A < that does not start a tag, as in "5 < 6", is text
        if (!/[a-z/!?]/i.test(source[lt + 1] ?? '')) {
            show('<')
            i = lt + 1
            continue
        }
        const gt = tagEnd(source, lt + 1)
        if (gt === -1) break
        const closing = source[lt + 1] === '/'
        tagName.lastIndex = lt
        const name = tagName.exec(source)?.[1]?.toLowerCase() ?? ''
        i = gt + 1
        if (!closing && HIDDEN.has(name)) {
            const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'ig')
            close.lastIndex = i
            if (!close.test(source)) break
            const end = tagEnd(source, close.lastIndex)
            if (end === -1) break
            i = end + 1
        } else if (name === 'br') {
            if (pre > 0) write('\n')
            else breaks = Math.min(2, breaks + 1)
        } else if (BLOCKS.has(name)) {
            endLine()
            if (name === 'pre') pre = Math.max(0, pre + (closing ? -1 : 1))
        } else if (CELLS.has(name)) {
            if (pre > 0) write(' ')
            else space = true
        }
    }
    return text
}

// A quote opens a value only after "=", as in the HTML tokenizer; elsewhere it is a plain
// character, and treating it as a value would hide the text up to the next quote
function tagEnd(source: string, start: number): number {
    let quote = ''
    let afterEquals = false
    for (let i = start; i < source.length; i++) {
        const char = source[i]!
        if (quote !== '') {
            if (char === quote) quote = ''
        } else if (char === '>') {
            return i
        } else if (afterEquals) {
            if (char === '"' || char === "'") quote = char
            if (!WHITESPACE.has(char)) afterEquals = false
        } else if (char === '=') {
            afterEquals = true
        }
    }
    return -1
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
