import { parseConfig } from './config'
import { readHeaderMetadata, senderDomain } from './mail'
import { triage } from './triage'

const METHODS = { info: 'log', warn: 'warn', error: 'error' } as const

export function createWorker(source: string): ExportedHandler<Env> {
    const config = parseConfig(source)
    return {
        async email(message, env) {
            // Secrets are not declared in wrangler.jsonc, so Env does not list them
            const secrets = env as unknown as Record<string, unknown>
            if (!message.canBeForwarded) {
                // forward() would fail on every retry, so the model is not asked
                const sender_domain = senderDomain(readHeaderMetadata(message.headers).from)
                console.error({ message: 'unforwardable', error: 'unforwardable', sender_domain })
                throw new Error('unforwardable')
            }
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
