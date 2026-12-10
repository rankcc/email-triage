import { describe, expect, it } from 'vitest'
import { readMail, senderDomain } from '../src/mail'
import { DEFAULT_MAIL, mime, stream } from './mime'

const ENVELOPE = { from: 'bounces+123@em.github.com', to: 'me@example.net' }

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

    it.each([undefined, ' \t\r\n'])('keeps the HTML as sent, alone when the plain part is %j', async text => {
        const html = '<html><body><p>Your code is <b>482913</b>.</p><style>p{color:red}</style></body></html>'
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, text, html })), ENVELOPE)
        expect(mail.text).toBe('')
        expect(mail.html).toBe(html)
    })

    // A plain part is often a stub that points at the HTML, so neither is chosen over the other
    it('keeps both parts when the mail has both', async () => {
        const mail = await readMail(stream(mime({ ...DEFAULT_MAIL, html: '<p>HTML version</p>' })), ENVELOPE)
        expect(mail.text).toBe(DEFAULT_MAIL.text)
        expect(mail.html).toBe('<p>HTML version</p>')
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
        expect(mail).toMatchObject({ from: '', fromName: '', subject: '', text: '', html: '', date: '' })
    })
})

describe('senderDomain', () => {
    it('is the lowercased part after the last @', () => {
        expect(senderDomain('NoReply@GitHub.com')).toBe('github.com')
        expect(senderDomain('"a@b"@mail.example')).toBe('mail.example')
        expect(senderDomain('')).toBe('')
    })
})
