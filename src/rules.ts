import type { Rule } from './config'

// The first rule whose conditions all hold: from and subject as the header fields give them, to as the envelope does
export function matchRule(rules: Rule[], mail: { from: string; to: string; subject: string }): Rule | undefined {
    const from = mail.from.toLowerCase()
    const to = mail.to.toLowerCase()
    // As one line, the way the subject is shown
    const subject = mail.subject.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim().toLowerCase()
    return rules.find(
        (rule) =>
            (rule.from === undefined || matchesPattern(rule.from, from)) &&
            (rule.to === undefined || matchesPattern(rule.to, to)) &&
            (rule.subject === undefined || matchesPattern(rule.subject, subject)),
    )
}

// Whether the whole text fits the pattern, where "*" stands for any text. The sender chooses the
// text, so this takes each part where it first fits and never goes back: a regular expression
// built from the pattern could be made to take minutes.
export function matchesPattern(pattern: string, text: string): boolean {
    const parts = pattern.split('*')
    if (parts.length === 1) return text === pattern
    const first = parts[0]!
    const last = parts.at(-1)!
    if (!text.startsWith(first)) return false
    let at = first.length
    for (const part of parts.slice(1, -1)) {
        const found = text.indexOf(part, at)
        if (found === -1) return false
        at = found + part.length
    }
    return text.length - last.length >= at && text.endsWith(last)
}
