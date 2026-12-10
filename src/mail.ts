import PostalMime, { type Address, addressParser, decodeWords } from 'postal-mime'

export interface Mail {
    envelopeFrom: string
    // The address this mail was delivered to, which tells catch-all aliases apart
    to: string
    from: string
    fromName: string
    subject: string
    date: string
    // The body as plain text and as HTML markup; a mail can carry either, both or neither
    text: string
    // As sent, apart from its style elements
    html: string
    attachments: string[]
}

export async function readMail(raw: ReadableStream<Uint8Array> | Uint8Array | string, envelope: { from: string; to: string }): Promise<Mail> {
    const email = await PostalMime.parse(raw)
    const from = mailbox(email.from)
    return {
        envelopeFrom: envelope.from,
        to: envelope.to,
        from: from.address,
        fromName: from.name,
        subject: email.subject ?? '',
        date: email.date ?? '',
        text: email.text?.trim() ?? '',
        html: email.html === undefined ? '' : (await withoutStyles(email.html)).trim(),
        attachments: email.attachments.flatMap((attachment) => (attachment.filename === null ? [] : [attachment.filename])),
    }
}

// A stylesheet says nothing the mail says, and a long one in <head> would use up the body limit
// before the content. The runtime's HTML parser finds the elements as a browser would.
async function withoutStyles(html: string): Promise<string> {
    const rewriter = new HTMLRewriter().on('style', {
        element(element) {
            element.remove()
        },
    })
    try {
        return await rewriter.transform(new Response(html)).text()
    } catch {
        // The parser stops at a memory limit, which deeply nested markup passes
        return html
    }
}

// How much of a header value leaves the Worker, in the prompt or in a webhook body
export const MAX_HEADER_CHARS = 512

export function cut(text: string, max: number): string {
    if (text.length <= max) return text
    // Keep a surrogate pair whole by cutting before it
    const end = /[\ud800-\udbff]/.test(text[max - 1] ?? '') ? max - 1 : max
    return text.slice(0, end)
}

// The header values a webhook body can quote. The sender wrote them at any length, so they are cut.
export function headerValues(from: string, subject: string, to: string): Record<'from' | 'sender_domain' | 'subject' | 'to', string> {
    return {
        from: cut(from, MAX_HEADER_CHARS),
        sender_domain: cut(senderDomain(from), MAX_HEADER_CHARS),
        subject: cut(subject, MAX_HEADER_CHARS),
        to: cut(to, MAX_HEADER_CHARS),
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
