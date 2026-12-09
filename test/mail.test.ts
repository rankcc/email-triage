import { describe, expect, it } from 'vitest'
import { htmlToText, readMail, senderDomain } from '../src/mail'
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

describe('htmlToText', () => {
    it('keeps visible text after an implicit head end and skips hidden head content', () => {
        const head = '<html><head><meta charset="UTF-8"><!-- <body> --><script>"<body>"</script><title>hidden</title>'
        expect(htmlToText(head + '<body><p>Receipt</p></body>')).toBe('Receipt')
        expect(htmlToText(head + '<p>Receipt</p>')).toBe('Receipt')
    })
    it('preserves offsets around Unicode text and mixed-case hidden tags', () => {
        expect(htmlToText('İstanbul<STYLE>.secret{}İ</sTyLe><B>Code</B>')).toBe('İstanbulCode')
        expect(htmlToText('<style>x</stylesheet>hidden</STYLE>visible')).toBe('visible')
    })

    it.each([
        ['<p title="A > B">Code</p>', 'Code'],
        ["<p title='A > B'>Code</p>", 'Code'],
        ['before <a title="unterminated > attribute', 'before'],
        ['<style>hidden</style data-x=">">Visible', 'Visible'],
    ])('respects quotes in %s', (html, visible) => {
        expect(htmlToText(html)).toBe(visible)
    })

    // A quote opens an attribute value only right after "=", as in the HTML tokenizer
    it.each([
        ['<a href="https://x.example"">Click</a> to verify. Your code is 482913.', 'Click to verify. Your code is 482913.'],
        ["<b class=it's>shown</b> and ' this", "shown and ' this"],
        ['<p title = "A > B">Code</p>', 'Code'],
    ])('takes a stray quote in %s as part of the tag', (html, visible) => {
        expect(htmlToText(html)).toBe(visible)
    })

    it('keeps the text and line structure, dropping markup, styles and comments', () => {
        const html = '<head><title>t</title></head><div>Hi&nbsp;there</div><!-- x --><p>a &amp; b<br>c &#20320; &#x597D;</p>'
        expect(htmlToText(html)).toBe('Hi there\na & b\nc 你 好')
    })

    it.each([
        ['table cells', '<table><tr><td>Your code</td><td>482913</td></tr><tr><th>Total</th><td>£25.00</td></tr></table>', 'Your code 482913\nTotal £25.00'],
        ['block starts', 'Hello<div>World</div>after', 'Hello\nWorld\nafter'],
        ['rules and lists', 'b<hr>c<ul><li>one</li><li>two</li></ul>after', 'b\nc\none\ntwo\nafter'],
        ['source line breaks', '<p>Line one\r\n   continues</p>\r\n\r\n\r\n\r\n<p>two</p>', 'Line one continues\ntwo'],
        ['line breaks in <pre>', '<pre>line 1\r\nline 2</pre>after', 'line 1\nline 2\nafter'],
        ['preformatted whitespace', '<p>A   B</p><pre>  AB  <b>12</b>\tX\n\n\n Y  </pre><p>C   D</p>', 'A B\n  AB  12\tX\n\n\n Y  \nC D'],
        ['whitespace at the edges of a preformatted body', '<pre>  A  </pre>', '  A  '],
        ['repeated <br>', 'a<br><br>b<br><br><br><br>c', 'a\n\nb\n\nc'],
    ])('lays out %s as a browser would', (_, html, visible) => {
        expect(htmlToText(html)).toBe(visible)
    })

    // Browsers end the head at the first element that does not belong there and show it in the
    // body, so the reader sees this text too
    it('keeps text that a browser moves out of the head', () => {
        const html = '<html><head><p>Shown by browsers</p><title>t</title></head><body><p>Receipt</p></body></html>'
        expect(htmlToText(html)).toBe('Shown by browsers\nReceipt')
    })

    it('leaves unknown entities as they are', () => {
        expect(htmlToText('&bogus; &#x110000;')).toBe('&bogus; �')
    })
})

describe('htmlToText on awkward markup', () => {
    it('keeps a < that does not open a tag, and drops what follows an unclosed tag', () => {
        expect(htmlToText('5 < 6 and <b>bold</b>')).toBe('5 < 6 and bold')
        expect(htmlToText('ok <a href="x')).toBe('ok')
        expect(htmlToText('ok <style>p{}')).toBe('ok')
        expect(htmlToText('ok <!-- never closed')).toBe('ok')
    })

    // Inputs that make backtracking regular expressions take quadratic time: minutes at these
    // sizes. workerd's clock stands still while code runs, so the test cannot time itself and
    // relies on finishing at all.
    it.each([
        ['unclosed tags', '<a'.repeat(400_000)],
        ['unclosed comments', '<!--'.repeat(200_000)],
        ['unclosed hidden elements', '<style>'.repeat(100_000)],
        ['entity-like runs', '&' + 'a'.repeat(800_000)],
    ])('stays linear on %s', (_, html) => {
        expect(htmlToText(html)).toBeTypeOf('string')
    })
})
