import { parseConfig } from './config'
import { triage } from './triage'
import { uuidv7 } from './uuid'

const METHODS = { info: 'log', warn: 'warn', error: 'error' } as const

export function createWorker(source: string): ExportedHandler<Env> {
    const config = parseConfig(source)
    return {
        async email(message, env) {
            // Secrets are not declared in wrangler.jsonc, so Env does not list them
            const secrets = env as unknown as Record<string, unknown>
            await triage(message, secrets, config, {
                fetch: (input, init) => fetch(input, init),
                id: () => uuidv7(Date.now()),
                // Workers Logs keeps an object's fields queryable
                log: (level, entry) => console[METHODS[level]](entry),
                nonce: () => `EMAIL-${crypto.randomUUID()}`,
                now: () => Date.now(),
            })
        },
    }
}
