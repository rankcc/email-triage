import { describe, expect, it } from 'vitest'
import { readMail, senderDomain } from '../src/mail'
import { DEFAULT_MAIL, mime, stream } from './mime'

const ENVELOPE = { from: 'bounces+123@em.github.com', to: 'me@example.net' }

const CLOUDFLARE_AUTH =
    'Authentication-Results: mx.cloudflare.net; dkim=pass header.d=github.com header.s=pf2023;\r\n' +
    ' dkim=fail header.d=other.example; dmarc=pass header.from=github.com policy.dmarc=reject;\r\n' +
    ' spf=pass (mx.cloudflare.net: domain of x; designates 1.2.3.4) smtp.mailfrom=em.github.com'

describe('readMail', () => {
    it('reads the header fields, the text body and the envelope', async () => {
        const mail = await readMail(stream(mime()), ENVELOPE)
        expect(mail).toEqual({
            envelopeFrom: 'bounces+123@em.github.com',
            to: 'me@example.net',
            from: 'noreply@github.com',
            fromName: 'GitHub',
            subject: 'Your sign-in code',
            date: '2026-12-02T10:00:00.000Z',
            body: 'Your code is 482913. It expires in 10 minutes.',
            bodyType: 'text/plain',
            attachments: [],
            auth: null,
        })
    })

    it('decodes encoded subjects and non-ASCII bodies', async () => {
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, subject: '您的验证码', text: '验证码：482913' })), ENVELOPE)
        expect(mail.subject).toBe('您的验证码')
        expect(mail.body).toBe('验证码：482913')
    })

    it.each([undefined, ' \t\r\n'])('uses the original HTML when the plain part is %j', async text => {
        const html = '<html><body><p>Your code is <b>482913</b>.</p><style>p{color:red}</style></body></html>'
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, text, html })), ENVELOPE)
        expect(mail.bodyType).toBe('text/html')
        expect(mail.body).toContain(html)
    })

    it('prefers the text part when the mail has both', async () => {
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, html: '<p>HTML version</p>' })), ENVELOPE)
        expect(mail.body).toBe(DEFAULT_MAIL.text)
        expect(mail.bodyType).toBe('text/plain')
    })

    it('lists attachments by file name, leaving out unnamed inline parts', async () => {
        const attachments = [
            { filename: 'invoice.pdf', type: 'application/pdf', content: '%PDF' },
            { filename: null, type: 'image/png', content: 'png', inline: true },
        ]
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, attachments })), ENVELOPE)
        expect(mail.attachments).toEqual(['invoice.pdf'])
    })

    it('copes with a mail that has no From, Subject or body', async () => {
        const mail = await readMail(stream('Message-ID: <x@example.com>\r\n\r\n'), ENVELOPE)
        expect(mail).toMatchObject({ from: '', fromName: '', subject: '', body: '', date: '' })
    })

    describe('sender authentication', () => {
        it("reads Cloudflare's results from the first Authentication-Results field", async () => {
            const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, prepend: [CLOUDFLARE_AUTH] })), ENVELOPE)
            expect(mail.auth).toEqual({ spfMailFrom: 'pass', dkim: ['pass', 'fail'], dmarc: 'pass' })
        })

        it('reports the MAIL FROM result when HELO passes first', async () => {
            const field = 'Authentication-Results: mx.cloudflare.net; spf=pass reason="x smtp.mailfrom=y" smtp.helo=mx.example; spf=fail smtp.mailfrom=user@example.net'
            const mail = await readMail(mime({ ...DEFAULT_MAIL, prepend: [field] }), ENVELOPE)
            expect(mail.auth).toEqual({ spfMailFrom: 'fail', dkim: [] })
        })

        it('ignores later fields, which the sender may have written', async () => {
            const prepend = ['Authentication-Results: mx.example.org; spf=fail', CLOUDFLARE_AUTH]
            const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, prepend })), ENVELOPE)
            expect(mail.auth).toBeNull()
        })

        it('reads a field in the shape Cloudflare writes, with HELO and ARC results', async () => {
            const field =
                'Authentication-Results: mx.cloudflare.net;\r\n' +
                ' dkim=pass header.d=example.org header.s=20260707 header.b=0lfI+BvU;\r\n' +
                ' dmarc=pass header.from=example.org policy.dmarc=none;\r\n' +
                ' spf=none (mx.cloudflare.net: no SPF records found for postmaster@mx.example.org) smtp.helo=mx.example.org;\r\n' +
                ' spf=pass (mx.cloudflare.net: domain of a@example.org designates 2001:db8::1 as permitted sender) smtp.mailfrom=a@example.org;\r\n' +
                ' arc=pass smtp.remote-ip="2001:db8::1"'
            const mail = await readMail(mime({ ...DEFAULT_MAIL, prepend: [field] }), ENVELOPE)
            expect(mail.auth).toEqual({ spfMailFrom: 'pass', dkim: ['pass'], dmarc: 'pass' })
        })

        // A value the sender chose, such as the HELO name, can carry a semicolon and whole results
        // of its own. They cannot be told from Cloudflare's, so a field that says anything twice
        // or strays from the syntax is not read at all.
        it.each([
            ['a second MAIL FROM result', 'spf=none smtp.helo=x; spf=pass smtp.mailfrom=y; spf=fail smtp.mailfrom=user@example.net'],
            ['a second DMARC result', 'dmarc=pass header.from=x; dkim=pass; dmarc=fail header.from=example.net'],
            ['a result that is not a result code', 'dkim=pass; dkim=the; dkim=sender; dmarc=pass'],
            ['a word outside any property', 'dkim=pass header.d=example.org signed by example.net; dmarc=pass'],
            ['a result without a method', 'dkim=pass; pass smtp.mailfrom=y'],
            // An open quote or comment would swallow the real results that follow it
            ['a quote that never closes', 'dkim=permerror header.s=a"b; dmarc=fail header.from=example.net; spf=fail smtp.mailfrom=a@example.net'],
            ['a quote opened inside one value and closed in another', 'dkim=pass header.s=a"b; dmarc=fail header.from=example.net; spf=none smtp.helo=h"; dmarc=pass'],
            ['a comment that never closes', 'dkim=pass (signed; dmarc=fail header.from=example.net'],
        ])('reads nothing from a field with %s', async (_, results) => {
            const mail = await readMail(mime({ ...DEFAULT_MAIL, prepend: [`Authentication-Results: mx.cloudflare.net; ${results}`] }), ENVELOPE)
            expect(mail.auth).toBeNull()
        })

        it('treats a field without results as no results', async () => {
            const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, prepend: ['Authentication-Results: mx.cloudflare.net; none'] })), ENVELOPE)
            expect(mail.auth).toEqual({ dkim: [] })
        })
    })
})

describe('senderDomain', () => {
    it('is the lowercased part after the last @', () => {
        expect(senderDomain('NoReply@GitHub.com')).toBe('github.com')
        expect(senderDomain('"a@b"@mail.example')).toBe('mail.example')
        expect(senderDomain('')).toBe('')
    })
})
