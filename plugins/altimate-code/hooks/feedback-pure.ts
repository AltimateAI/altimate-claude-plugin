// The helpers of feedback that take no engine and register nothing; the rest is in integrations.tsx.
import type { PluginOptions } from 'claude-code'

import { redactionForms, redactionValues } from './dbt-mods-core'
import type { DoctorFacts } from './last-problem'
import { integrationsBandOn } from './workspace-mods'

export const REPO = 'AltimateAI/altimate-claude-plugin'

/** The repository as `gh` is given it: with its host, so a `GH_HOST` set for another GitHub never redirects the call. */
export const GH_REPO = `github.com/${REPO}`


export const LABEL = 'feedback'

/** The issue link is kept under this many characters: GitHub refuses a longer one. */
export const MAX_URL = 7000

export const MAX_DESCRIPTION = 4000

export const MAX_TITLE = 80

export const DRY_RUN_ENV = 'ALTIMATE_FEEDBACK_DRY_RUN'

export const CONFIRM = '--confirm'

export const CANCEL = '--cancel'

export const WITH_ERROR = '--with-error'

export const TRUNCATION_NOTE = '\n\n[Cut to fit the link: the full text was shown before it was opened.]'

export const onUnlessFalse = (value: unknown) => value !== false

export const offUnlessTrue = (value: unknown) => value === true || value === 'true'

/**
 * The plugin settings that are shown, each read the way the feature it switches reads it, so the issue says what is in effect:
 * an allow-list, so a setting that holds a path or a name is never read.
 */
export const SETTINGS: ReadonlyArray<readonly [string, string, (value: unknown, all: PluginOptions | Record<string, unknown>) => boolean]> = [
  ['dbt_mods', 'dbt helpers', onUnlessFalse],
  ['healthBlocksPush', 'project health blocks git push', offUnlessTrue],
  ['commentsInContext', 'team comments in context', onUnlessFalse],
  ['show_edit_impact', 'edit impact notes', offUnlessTrue],
  ['integrationsBand', 'offers of found integrations', (_, all) => integrationsBandOn(all)],
  ['workspaceMods', 'Altimate workspace Mods (integrations, team comments)', offUnlessTrue],
]

// ─── Redaction ────────────────────────────────────────────────────────────────────────────────────────
//
// Every rule reads the text as it was written and only reports spans to cut; the spans are merged and cut in one pass. A rule never
// sees another rule's mask, so one cannot hide a key, a value or a path from another (a profile value that is also a key's name,
// a secret that begins like a path).

export const MASK = '‹redacted›'

export const HOME_MASK = '<path under home>'

export type Span = { start: number; end: number; home: boolean }

export const CREDENTIAL_WORD = String.raw`(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|account[_-]?key|shared[_-]?access[_-]?key|private[_-]?key|(?:encryption|signing|master|client)[_-]?key|credential|cookie|session[_-]?id|authorization)s?`

export const ENDS_IN_CREDENTIAL = new RegExp(`${CREDENTIAL_WORD}$`, 'i')

export const CREDENTIAL_SEGMENT = new RegExp(String.raw`(?:^|[_.-])${CREDENTIAL_WORD}[_.-]`, 'i')

/**
 * Whether a key names a credential: it ends in a credential word (DBT_PASSWORD, access_token, client_secret, mypassword), or has one as a
 * whole part of its name (SECRET_KEY, DBT_ENV_SECRET_PG, password_file). Keys are found whole first and only then tested, so no rule
 * reads a long name again from every position in it.
 */
export const isCredentialKey = (name: string) => name.length <= 200 && (ENDS_IN_CREDENTIAL.test(name) || CREDENTIAL_SEGMENT.test(name))

// A YAML line of a key (yamlSpans keeps only credential keys): a block-scalar header (`password: |`, `secret: >- # note`) or an empty value takes the indented lines after it,
// a quoted value that does not close on its line takes the indented lines after it up to its closing quote, and a plain value
// (`password: correct horse battery staple`) is the rest of its line and its indented continuation lines.
export const KEY_LINE = String.raw`^([ \t]*(?:-[ \t]+)?["']?([\w.-]+)(?:\\*["'])?[ \t]*:[ \t]*)`

export const BLOCK_HEADER = new RegExp(String.raw`${KEY_LINE}[|>](?:\d[+-]?|[+-]\d?)?[ \t]*(?:#.*)?$`, 'i')

export const PLAIN_VALUE = new RegExp(String.raw`${KEY_LINE}(?![|>"'])(\S.*)$`, 'i')

export const EMPTY_VALUE = new RegExp(String.raw`${KEY_LINE}(?:#.*)?$`, 'i')

export const QUOTED_VALUE = new RegExp(String.raw`${KEY_LINE}(["'])(.*)$`, 'i')

/** A YAML quoted value that closes on its own line: `"…"` with backslash escapes, `'…'` with doubled apostrophes. */
export const closesOnLine = (quote: string, rest: string) => (quote === '"' ? /^(?:[^"\\]|\\.)*"/ : /^(?:[^']|'')*'(?!')/).test(rest)

/** A line's indentation in columns, a tab to the next multiple of `tab` (pasted text mixes tabs and spaces, so both readings are used). */
export function widthOf(indent: string, tab: number): number {
  let width = 0
  for (const char of indent) width = char === '\t' ? width + tab - (width % tab) : width + 1
  return width
}

export const SIBLING_KEY = /^[ \t]*(?:-[ \t]+)?["']?[^\s:"']+["']?[ \t]*:(?:[ \t]|$)/

/** Each pattern's group 1, when it has one, is text that stays (a key, a scheme); the rest of the match is cut. */
export const SECRET_PATTERNS: RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /(?<![\w-])eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{4,}/g,
  // Databricks personal access tokens and Google API keys, which are shorter than a long run below.
  /\bdapi[0-9a-f]{32}(?:-\d)?\b/g,
  /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
  // dbt Cloud service tokens and Slack webhook paths.
  /\bdbtc_[A-Za-z0-9_-]{20,}/g,
  /(hooks\.slack\.com\/services\/)[A-Za-z0-9/]+/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b((?:proxy-)?authorization["']?\s*[:=]\s*)[^\n]+/gi,
  /\b((?:Bearer|Basic|Digest|Token)\s+)[A-Za-z0-9._~+/=-]{8,}/g,
  // user:password@host in a connection string or URL. A rule that may fail after reading far starts only where its run of characters
  // starts, or reads a bounded length from each start, so a long run that never matches is not read to its end from every position in it.
  /((?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+(?=@)/gi,
  // A connection string's password: a quoted or braced value to its own closing delimiter (ODBC `PWD={a b};`, `}}` is a literal brace), or a
  // value that runs to the next `;`, spaces included; the last field of a string (after a `;`, or alone on its line) runs to the end of the line,
  // or to its closing quote when it is quoted, so the words after it stay.
  /((?<![\w.-])(?:pwd|password|pass|accountkey|sharedaccesskey)\s*=\s*)(?:"(?:[^"\\\n]|\\.|"")*"|'(?:[^'\\\n]|\\.|'')*'|\{(?:[^}\n]|\}\}){0,256}\}|[^;\n]{0,256}(?=;))/gi,
  /((?:^|(?<=;))[ \t]*(?:pwd|password|pass|accountkey|sharedaccesskey)[ \t]*=[ \t]*)(?:"(?:[^"\\\n]|\\.|"")*"|'(?:[^'\\\n]|\\.|'')*'|\{(?:[^}\n]|\}\}){0,256}\}|(?=[^\s;])[^;\n]*$)/gim,
  // A long unbroken run of key-like characters.
  /(?<![A-Za-z0-9_+-])(?=[A-Za-z0-9_+-]*\d)[A-Za-z0-9_+-]{40,}={0,2}/g,
]

// A value after a credential key: a quoted value to its own closing quote (a backslash escape or a doubled quote is inside it; so is a
// JSON-escaped quote, to the escaped quote of the same depth; a quote left open runs to the end of its line, never past it) or the rest of
// the word, a shell-escaped space (`correct\ horse`) included, up to a `;` that starts the next `key=` field. Read from where the key ends.
export const KEY_VALUE = /(?:"(?:[^"\\\n]|\\.|"")*(?:"|(?=\n)|$)|'(?:[^'\\\n]|\\.|'')*(?:'|(?=\n)|$)|(?<!\\)(\\+)"(?:(?!(?<!\\)\1")[^\n])*(?<!\\)\1"|(?:\\[^\n]|[^\s;\\]|;(?!\w+=))+)/y

/** Each rule's group 1 is the text before the value, group 2 the key's name; the value is read with KEY_VALUE, or is group 3 when there is one. */
export const KEYED_PATTERNS: RegExp[] = [
  // `key=value`, `key: value`, `"key": "value"`, `"key" => "value"`, JSON-escaped keys.
  /(?<![\w.-])(([\w.-]+)(?:\\*["'])?\s*(?:=>|[:=])\s*)/g,
  // A key inside a YAML flow mapping (`{password: correct horse, user: bob}`): the value runs to the next `,` or `}`, over indented lines too,
  // and may start on the line after its key. A value never holds a flow bracket, so a nested mapping's keys are read as keys.
  /([{,][ \t]*["']?([\w.-]+)["']?[ \t]*:(?:[ \t]+|[ \t]*\n[ \t]+))(?!["'])([^,{}[\]\n]+(?:\n[ \t]+[^,{}[\]\n]+)*)/g,
  // A command-line flag (`--password hunter2`, `--password "correct horse"`): its argument.
  /(?<![\w-])(--?([\w-]+)[ \t]+)(?!-)/g,
]

export function patternSpans(text: string): Span[] {
  const spans: Span[] = []
  for (const pattern of SECRET_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index + (match[1]?.length ?? 0)
      const end = match.index + match[0].length
      if (end > start) spans.push({ start, end, home: false })
    }
  }
  for (const pattern of KEYED_PATTERNS) {
    pattern.lastIndex = 0
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      if (!isCredentialKey(match[2]!)) continue
      const start = match.index + match[1]!.length
      let end = match.index + match[0].length
      if (match[3] === undefined) {
        KEY_VALUE.lastIndex = start
        end = KEY_VALUE.exec(text) ? KEY_VALUE.lastIndex : start
      }
      if (end > start) spans.push({ start, end, home: false })
      // The next key is looked for after the value: one already cut is not read again from every key inside it.
      pattern.lastIndex = Math.max(pattern.lastIndex, end)
    }
  }
  return spans
}

/**
 * The YAML values under credential keys: the rest of a line and its indented continuation lines; the indented lines (blank ones between
 * them too) after a block-scalar header or an empty value; the indented lines after a quoted value left open on its line, up to the one
 * that closes it.
 */
export function yamlSpans(text: string): Span[] {
  const spans: Span[] = []
  const lines = text.split('\n')
  let offset = 0
  const starts = lines.map(line => {
    const at = offset
    offset += line.length + 1
    return at
  })
  const bare = (line: string) => line.replace(/\r$/, '')
  for (let i = 0; i < lines.length; i++) {
    const line = bare(lines[i]!)
    const plainValue = PLAIN_VALUE.exec(line)
    const header = plainValue ? null : (BLOCK_HEADER.exec(line) ?? EMPTY_VALUE.exec(line))
    const quoted = plainValue || header ? null : QUOTED_VALUE.exec(line)
    // A quoted value that closes on its own line is the credential-key pattern's to cut.
    if (quoted && closesOnLine(quoted[3]!, quoted[4]!)) continue
    const keyLine = plainValue ?? header ?? quoted
    if (!keyLine || !isCredentialKey(keyLine[2]!)) continue
    // The value goes on over the lines after it indented deeper than its key (a list item's `- ` counts as indentation), or as deep but not
    // a key themselves (tab-indented text pasted under a key): a plain value's continuation lines, a block's or an empty value's indented
    // lines. A sibling key at the key's depth, or a shallower line, ends it. A quoted value ends at the line that closes its quote.
    const keyIndent = /^[ \t]*(?:-[ \t]+)?/.exec(line)![0]
    const closing = quoted ? new RegExp(quoted[3] === '"' ? '(?:^|[^\\\\])(?:\\\\\\\\)*"' : "(?:^|[^'])(?:'')*'(?!')") : null
    let last = i
    for (let next = i + 1; next < lines.length; next++) {
      const candidate = bare(lines[next]!)
      if (!/\S/.test(candidate)) continue
      const indent = /^[ \t]*/.exec(candidate)![0]
      // Deeper with a tab read as 8 columns or as 1 counts, so a mix of tabs and spaces is read toward cutting.
      const deeper = widthOf(indent, 8) > widthOf(keyIndent, 8) || widthOf(indent, 1) > widthOf(keyIndent, 1)
      if (!(deeper || (widthOf(indent, 8) === widthOf(keyIndent, 8) && indent !== '' && !SIBLING_KEY.test(candidate)))) break
      last = next
      if (closing?.test(candidate)) break
    }
    const end = starts[last]! + bare(lines[last]!).length
    if (end > starts[i]! + keyLine[1]!.length) spans.push({ start: starts[i]! + keyLine[1]!.length, end, home: false })
    i = last
  }
  return spans
}

/** Every place a value of the dbt profile the plugin holds appears, in any of the forms dbt may print it. */
export function valueSpans(text: string): Span[] {
  const spans: Span[] = []
  for (const form of new Set(redactionValues().flatMap(redactionForms))) {
    for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + form.length)) spans.push({ start: at, end: at + form.length, home: false })
  }
  return spans
}

export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The home folder forms to look for, from the values of HOME and USERPROFILE. */
export function homeForms(homes: readonly string[]): string[] {
  const forms = new Set<string>()
  for (const home of homes) {
    const trimmed = home.replace(/[\\/]+$/, '')
    // A root (`/`) or a one-segment value would match everything.
    if (trimmed.length < 3) continue
    forms.add(trimmed)
    forms.add(trimmed.replace(/\\/g, '/'))
    forms.add(trimmed.replace(/\//g, '\\'))
    // As JSON or a Python repr writes a path: backslashes doubled, or slashes escaped.
    forms.add(trimmed.replace(/\\/g, '\\\\'))
    forms.add(trimmed.replace(/\//g, '\\/'))
  }
  return [...forms].sort((a, b) => b.length - a.length)
}

export const PATH_SEGMENT = `(?:[^\\s'"\`<>()\\\\/]|'(?=[A-Za-z0-9])|\\([^\\s()'"\`<>]*\\))`

// The rest of a path after its home folder: segments, and a space inside one when a separator follows within eight words
// ("Client Files/acme"). A path that ends in a space-separated word ("Client Files") is cut at the space unless it is quoted.
export const PATH_TAIL = `(?:[\\\\/]${PATH_SEGMENT}*(?: (?=(?:${PATH_SEGMENT}+ ){0,7}${PATH_SEGMENT}+[\\\\/])${PATH_SEGMENT}+)*)*`

/**
 * Every path under the home folder, and every `~/…` path: a quoted one up to its own closing quote within 1024 characters (a quote of another
 * kind, or an escaped one, is part of the name), an unquoted one with the spaces inside its folder names.
 */
export function homeSpans(text: string, homes: readonly string[]): Span[] {
  const spans: Span[] = []
  // `~` stands for the home folder whoever the user is, so it counts only before a separator.
  const forms = [...homeForms(homes).map(form => escapeRegex(form)), '(?<![\\w.~/\\\\-])~(?=[\\\\/])']
  for (const home of forms) {
    for (const quote of ['"', "'", '`']) {
      for (const match of text.matchAll(new RegExp(`${quote}${home}(?:[^${quote}\\n\\\\]|\\\\.){0,1024}${quote}`, 'gi'))) spans.push({ start: match.index + 1, end: match.index + match[0].length - 1, home: true })
    }
    for (const match of text.matchAll(new RegExp(`${home}${PATH_TAIL}`, 'gi'))) spans.push({ start: match.index, end: match.index + match[0].length, home: true })
  }
  return spans
}

/** The text with every span cut: overlapping and touching spans become one, and say "redacted" unless every part was a home path. */
export function feedbackCut(text: string, spans: Span[]): string {
  const sorted = spans.filter(span => span.end > span.start).sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Span[] = []
  for (const span of sorted) {
    const last = merged[merged.length - 1]
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end)
      last.home = last.home && span.home
    } else merged.push({ ...span })
  }
  let out = ''
  let at = 0
  for (const span of merged) {
    out += text.slice(at, span.start) + (span.home ? HOME_MASK : MASK)
    at = span.end
  }
  return out + text.slice(at)
}

export const secretSpans = (text: string) => [...patternSpans(text), ...yamlSpans(text), ...valueSpans(text)]

/** The text with every token, key, password, connection-string credential and value of the dbt profile cut out. */
export function redactSecrets(text: string): string {
  return feedbackCut(text, secretSpans(text))
}

/** The text with every path under the home folder, and every `~/…` path, cut out. */
export function withoutHome(text: string, homes: readonly string[]): string {
  return feedbackCut(text, homeSpans(text, homes))
}

/** Secrets and home paths together, found in the text as written. */
export function redactAll(text: string, homes: readonly string[]): string {
  return feedbackCut(text, [...secretSpans(text), ...homeSpans(text, homes)])
}

export const FEEDBACK_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

export const feedbackPlain = (text: string) => text.replace(/\r\n?/g, '\n').replace(FEEDBACK_CONTROL, '').replace(LONE_SURROGATE, '')

/** The longest text read at all: a longer one is refused, not cut, so no secret is ever split before it is redacted. */
export const MAX_INPUT = 100_000

/**
 * What the person typed, as it will be filed: secrets and home-folder paths out of the whole text first, then cut to length,
 * so a secret that straddles the cut is gone whole. The person's other words are kept.
 */
export function cleanDescription(text: string, homes: readonly string[]): string {
  const clean = redactAll(feedbackPlain(text).trim(), homes)
  return Array.from(clean.trim()).slice(0, MAX_DESCRIPTION).join('')
}

// ─── The facts ────────────────────────────────────────────────────────────────────────────────────────

export type Facts = {
  plugin: string
  altimate: { name: string; version: string } | null
  claudeCode: string
  os: string
  doctor: DoctorFacts
  settings: Array<[string, boolean]>
  problem: { source: string; text: string } | null
}

export type Draft = { title: string; body: string; withProblem: boolean }

export const FEEDBACK_OS = new Set(['macos', 'linux', 'windows', 'wsl'])

export type Ask = { withProblem: boolean }

// ─── The draft ────────────────────────────────────────────────────────────────────────────────────────

/** The first line of the description, as the issue title. */
export function feedbackTitleOf(description: string): string {
  const first = description.split('\n').find(line => line.trim()) ?? ''
  const oneLine = first.replace(/\s+/g, ' ').trim()
  const chars = Array.from(oneLine)
  return `Feedback: ${chars.length > MAX_TITLE ? `${chars.slice(0, MAX_TITLE - 1).join('')}…` : oneLine}`
}

/** The prefilled new-issue link. A body too long for the link is cut, on a character boundary, and says so. */
export function issueUrl(draft: Pick<Draft, 'title' | 'body'>, max = MAX_URL): { url: string; truncated: boolean } {
  const make = (body: string) => `https://github.com/${REPO}/issues/new?title=${encodeURIComponent(draft.title)}&body=${encodeURIComponent(body)}`
  const whole = make(draft.body)
  if (whole.length <= max) return { url: whole, truncated: false }
  const chars = Array.from(draft.body)
  let low = 0
  let high = chars.length
  // The longest start of the body that fits with the note after it.
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (make(chars.slice(0, mid).join('') + TRUNCATION_NOTE).length <= max) low = mid
    else high = mid - 1
  }
  return { url: make(chars.slice(0, low).join('') + TRUNCATION_NOTE), truncated: true }
}

// ─── Sending ──────────────────────────────────────────────────────────────────────────────────────────

export const feedbackQuote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`

export const feedbackFirstLine = (text: string) => (text.split('\n').find(line => line.trim()) ?? '').trim().slice(0, 200)

export const usage = `Say what happened, in your own words:
  /altimate-feedback <what happened>
Add ${WITH_ERROR} to attach the last plugin error (redacted). You will see the exact issue before anything is sent.`

export function preview(draft: Draft): string {
  return [
    `Draft issue for ${REPO}. Nothing has been sent.`,
    '',
    `Title: ${draft.title}`,
    '',
    'Body:',
    draft.body,
    '',
    '---',
    `Create it: /altimate-feedback ${CONFIRM}   (uses gh when it is installed and signed in, else gives a prefilled link)`,
    `Discard it: /altimate-feedback ${CANCEL}   ·   Change it: run the command again with new text`,
  ].join('\n')
}
