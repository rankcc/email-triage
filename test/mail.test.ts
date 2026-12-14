import { describe, expect, it } from 'vitest'
import { headerValues, readHeaderMetadata, readMail, senderDomain } from '../src/mail'
import { DEFAULT_MAIL, mime, stream } from './mime'

const ENVELOPE = { from: 'bounces+123@em.github.com', to: 'me@example.net' }

describe('readMail', () => {
    it('reads the header fields, the text body and the envelope', async () => {
        const mail = await readMail(stream(mime()), ENVELOPE)
        expect(mail).toEqual({
            envelopeFrom: 'bounces+123@em.github.com',
            to: 'me@example.net',
            toSource: 'envelope',
            from: 'noreply@github.com',
            fromName: 'GitHub',
            subject: 'Your sign-in code',
            date: '2026-12-02T10:00:00.000Z',
            bulkHeaders: [],
            text: 'Your code is 482913. It expires in 10 minutes.',
            html: '',
            attachments: [],
        })
    })

    it('decodes encoded subjects and non-ASCII bodies', async () => {
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, subject: '您的验证码', text: '验证码：482913' })), ENVELOPE)
        expect(mail.subject).toBe('您的验证码')
        expect(mail.text).toBe('验证码：482913')
    })

    it.each([undefined, ' \t\r\n'])('keeps the HTML markup, alone when the plain part is %j', async text => {
        const html = '<html><body><!-- hidden --><p style="color:red">Your code is <b>482913</b>.</p><script>track()</script></body></html>'
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, text, html })), ENVELOPE)
        expect(mail.text).toBe('')
        expect(mail.html).toBe(html)
    })

    // A stylesheet says nothing the mail says, and a long one in <head> would use up the body limit
    it('removes style elements, wherever they are', async () => {
        const html =
            '<style>a{}</style>\n<html><head><title>Code</title><STYLE type="text/css">p{color:red}</STYLE></head>' +
            '<body><style>b{}</style ><p>Your code is 482913.</p><svg><style>c{}</style></svg></body></html>'
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, text: undefined, html })), ENVELOPE)
        expect(mail.html).toBe('<html><head><title>Code</title></head><body><p>Your code is 482913.</p><svg></svg></body></html>')
    })

    it.each([
        '<!-- <style> --><p>Your code is 482913.</p>',
        '<a title="<style>">link</a><p>Your code is 482913.</p>',
        '<textarea><style>a{}</style></textarea><p>Your code is 482913.</p>',
        '<script>var s = "<style>"</script><p>Your code is 482913.</p>',
        '<meta charset="iso-2022-jp"><p>验证码 café 482913</p>',
    ])('keeps what only looks like a style element: %s', async html => {
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, text: undefined, html })), ENVELOPE)
        expect(mail.html).toBe(html)
    })

    // A browser reads the rest of the markup as the stylesheet, so the reader does not see it either
    it('removes what follows a style element that is never closed', async () => {
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, text: undefined, html: '<p>before</p><style>p{} <p>after</p>' })), ENVELOPE)
        expect(mail.html).toBe('<p>before</p>')
    })

    // The runtime's parser stops at a memory limit, which nesting this deep passes, and at a
    // style element whose reading depends on the markup around it
    it.each([
        ['deep nesting', `${'<div>'.repeat(100_000)}<style>a{}</style>deep`],
        ['a style element in a select', '<select><style>a{}</style></select><p>Your code is 482913.</p>'],
    ])('keeps the HTML as sent when the parser gives up on it: %s', async (_, html) => {
        const mail = await readMail(`Content-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n`, ENVELOPE)
        expect(mail.html).toBe(html)
    })

    // A plain part is often a stub that points at the HTML, so neither is chosen over the other
    it('keeps both parts when the mail has both', async () => {
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, html: '<p>HTML version</p>' })), ENVELOPE)
        expect(mail.text).toBe(DEFAULT_MAIL.text)
        expect(mail.html).toBe('<p>HTML version</p>')
    })

    it('lists each attachment, named or not, with its type, its size and whether it is inline', async () => {
        const attachments = [
            { filename: 'invoice.pdf', type: 'application/pdf', content: '%PDF' },
            { filename: null, type: 'image/png', content: 'png', inline: true },
        ]
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, attachments })), ENVELOPE)
        expect(mail.attachments).toEqual([
            { name: 'invoice.pdf', type: 'application/pdf', bytes: 4, inline: false },
            { name: '', type: 'image/png', bytes: 3, inline: true },
        ])
    })

    // What a bulk sender adds says more about a mail of images than its body does
    it('keeps the bulk-mail header fields the mail has, as sent', async () => {
        const headers = { 'List-ID': 'Shop News <news.shop.example>', Precedence: 'bulk', 'List-Unsubscribe': '<https://shop.example/unsub?u=1>', 'X-Mailer': 'Shop' }
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, headers })), ENVELOPE)
        expect(mail.bulkHeaders).toEqual([
            { name: 'List-Unsubscribe', value: '<https://shop.example/unsub?u=1>' },
            { name: 'List-Id', value: 'Shop News <news.shop.example>' },
            { name: 'Precedence', value: 'bulk' },
        ])
    })

    // The parser keeps a copy of the message for each level it reads into, so a small mail
    // nested ten deep could use up the Worker's memory
    it('reads a forwarded message into the body, but not a message inside that one', async () => {
        const nested = (boundary: string, text: string, inner: string) =>
            [
                `Content-Type: multipart/mixed; boundary=${boundary}`,
                '',
                `--${boundary}`,
                'Content-Type: text/plain',
                '',
                text,
                `--${boundary}`,
                'Content-Type: message/rfc822',
                '',
                inner,
                `--${boundary}--`,
                '',
            ].join('\r\n')
        const second = 'Subject: second\r\nContent-Type: text/plain\r\n\r\nsecond level\r\n'
        const first = `Subject: first\r\n${nested('inner', 'first level', second)}`
        const mail = await readMail(`From: a@example.org\r\nSubject: outer\r\n${nested('outer', 'outer level', first)}`, ENVELOPE)
        expect(mail.text).toContain('outer level')
        expect(mail.text).toContain('first level')
        expect(mail.text).not.toContain('second level')
    })

    it('copes with a mail that has no From, Subject or body', async () => {
        const mail = await readMail(stream('Message-ID: <x@example.com>\r\n\r\n'), ENVELOPE)
        expect(mail).toMatchObject({ from: '', fromName: '', subject: '', text: '', html: '', date: '' })
    })
})

// Mail forwarded on from a mailbox that collects the aliases reaches the Worker addressed to its
// own route, so the alias it was sent to is read from the headers
describe('the alias a mail was sent to', () => {
    const ALIASES = ['alias.example', 'other.example']
    const FORWARDED = { from: 'bounces@gmail.example', to: 'triage@worker.example' }
    const read = (to: string | undefined, headers: Record<string, string> = {}, aliases: readonly string[] = ALIASES) =>
        readMail(stream(mime({ ...DEFAULT_MAIL, to, headers })), FORWARDED, aliases)

    it('is the address in To on an alias domain', async () => {
        expect(await read('Shop <shop@alias.example>')).toMatchObject({ to: 'shop@alias.example', toSource: 'to' })
    })

    it('is looked for in Cc when no address in To is on an alias domain', async () => {
        expect(await read('friend@example.org', { Cc: 'Club <club@other.example>' })).toMatchObject({ to: 'club@other.example', toSource: 'cc' })
        expect(await read(undefined, { Cc: 'club@alias.example' })).toMatchObject({ to: 'club@alias.example', toSource: 'cc' })
    })

    it('is the first one on an alias domain, To before Cc, when there are several', async () => {
        const mail = await read('friend@example.org, first@alias.example, second@other.example', { Cc: 'cc@alias.example' })
        expect(mail).toMatchObject({ to: 'first@alias.example', toSource: 'to' })
    })

    it('is found inside an address group', async () => {
        expect(await read('Team: friend@example.org, team@alias.example;')).toMatchObject({ to: 'team@alias.example', toSource: 'to' })
    })

    // Domains ignore case; the address goes on as written
    it('matches the domain whatever its case', async () => {
        expect(await read('Shop@Alias.EXAMPLE')).toMatchObject({ to: 'Shop@Alias.EXAMPLE', toSource: 'to' })
    })

    it('matches only the domains listed, not their subdomains or look-alikes', async () => {
        for (const to of ['x@mail.alias.example', 'x@alias.example.org', 'x@notalias.example', '"x@alias.example"@example.org']) {
            expect(await read(to)).toMatchObject({ to: 'triage@worker.example', toSource: 'unknown' })
        }
    })

    it('keeps the envelope recipient, as unknown, when neither To nor Cc has one, or there is no To', async () => {
        expect(await read('friend@example.org', { Cc: 'other@example.org' })).toMatchObject({ to: 'triage@worker.example', toSource: 'unknown' })
        expect(await read(undefined)).toMatchObject({ to: 'triage@worker.example', toSource: 'unknown' })
    })

    // Mail Email Routing delivers straight to an alias: the sender cannot choose the envelope recipient
    it('is the envelope recipient when that is on an alias domain, whatever the headers say', async () => {
        const direct = (to: string) => readMail(stream(mime({ ...DEFAULT_MAIL, to })), { from: FORWARDED.from, to: 'real@alias.example' }, ALIASES)
        expect(await direct('spoof@alias.example')).toMatchObject({ to: 'real@alias.example', toSource: 'envelope' })
        expect(await direct('friend@example.org')).toMatchObject({ to: 'real@alias.example', toSource: 'envelope' })
        expect(readHeaderMetadata(new Headers({ To: 'spoof@alias.example' }), 'Real@Alias.example', ALIASES)).toMatchObject({ to: 'Real@Alias.example', toSource: 'envelope' })
    })

    it('is the envelope recipient, as before, when no alias domains are configured', async () => {
        expect(await read('shop@alias.example', {}, [])).toMatchObject({ to: 'triage@worker.example', toSource: 'envelope' })
    })

    // Mail too large to parse, and mail Cloudflare will not forward, are known by their headers alone
    it('is read the same way from the headers alone', () => {
        const headers = new Headers({ From: 'Shop <hello@shop.example>', To: 'friend@example.org', Cc: 'Me <shop@alias.example>' })
        expect(readHeaderMetadata(headers, FORWARDED.to, ALIASES)).toEqual({ from: 'hello@shop.example', subject: '', to: 'shop@alias.example', toSource: 'cc' })
        expect(readHeaderMetadata(headers, FORWARDED.to, [])).toMatchObject({ to: 'triage@worker.example', toSource: 'envelope' })
        expect(readHeaderMetadata(new Headers(), FORWARDED.to, ALIASES)).toMatchObject({ to: 'triage@worker.example', toSource: 'unknown' })
    })
})

describe('headerValues', () => {
    // An encoded-word can carry line breaks and control characters into a decoded header
    it('holds each value to one line', () => {
        expect(headerValues('a\u0000b@Example.org\r\n', ' Code\r\n\t482913\u0007 \u2028now', 'me@example.net\n')).toEqual({
            from: 'a b@Example.org',
            sender_domain: 'example.org',
            subject: 'Code 482913 now',
            to: 'me@example.net',
        })
    })

    it('cuts each value at 512 characters', () => {
        const values = headerValues(`${'a'.repeat(600)}@example.org`, 's'.repeat(600), 't'.repeat(600))
        expect(values).toEqual({ from: 'a'.repeat(512), sender_domain: 'example.org', subject: 's'.repeat(512), to: 't'.repeat(512) })
    })
})

describe('senderDomain', () => {
    it('is the lowercased part after the last @', () => {
        expect(senderDomain('NoReply@GitHub.com')).toBe('github.com')
        expect(senderDomain('"a@b"@mail.example')).toBe('mail.example')
        expect(senderDomain('')).toBe('')
    })
})
