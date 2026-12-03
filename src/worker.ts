import { addressParser, decodeWords } from 'postal-mime'
import { postWebhook } from './actions'
import { parseConfig, type WebhookAction } from './config'
import { senderDomain } from './mail'
import { triage } from './triage'

const METHODS = { info: 'log', warn: 'warn', error: 'error' } as const

export function createWorker(source: string): ExportedHandler<Env> {
    const config = parseConfig(source)
    return {
        async email(message, env) {
            // Secrets are not declared in wrangler.jsonc, so Env does not list them
            const secrets = env as unknown as Record<string, unknown>
            if (!message.canBeForwarded) return handleUnforwardable(message, secrets, config.unforwardableWebhook)
            await triage(message, secrets, config, {
                fetch: (input, init) => fetch(input, init),
                // Workers Logs keeps an object's fields queryable
                log: (level, entry) => console[METHODS[level]](entry),
                nonce: () => `EMAIL-${crypto.randomUUID()}`,
                now: () => Date.now(),
            })
        },
    }
}

async function handleUnforwardable(message: ForwardableEmailMessage, env: Record<string, unknown>, hook?: WebhookAction): Promise<void> {
    if (!hook) {
        console.error({ message: 'unforwardable' })
        throw new Error('unforwardable')
    }
    const from = addressParser(message.headers.get('from') ?? '', { flatten: true })[0]?.address ?? ''
    const values = { from, sender_domain: senderDomain(from), subject: decodeWords(message.headers.get('subject') ?? ''), to: message.to }
    const result = await postWebhook(hook, { values, env, fetch })
    const entry = { message: 'unforwardable', webhooks: [result] }
    if (result.status !== 'sent') {
        console.error(entry)
        throw new Error('unforwardable_notification_failed')
    }
    console.warn(entry)
}
