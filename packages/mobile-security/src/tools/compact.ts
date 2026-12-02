/**
 * Compaction of SBM responses before they reach the model. The gateway
 * forwards tool output as-is, so results are paginated envelopes with bounded
 * strings and a hard size cap.
 */

/** Hard cap on serialized output; anything above is cut and flagged. */
export const MAX_RESULT_CHARS = 25_000;
const MAX_STRING_CHARS = 300;
const MAX_ARRAY_ITEMS = 100;
const MAX_DEPTH = 8;
/** Readable template text is kept in full up to this size (still under MAX_RESULT_CHARS). */
export const MAX_TEMPLATE_TEXT_CHARS = 20_000;

const NAMED_ENTITIES: Record<string, string> = {
    lt: '<',
    gt: '>',
    quot: '"',
    amp: '&',
    apos: "'",
    nbsp: ' ',
    copy: '\u00a9',
    reg: '\u00ae',
    trade: '\u2122',
    hellip: '\u2026',
    ndash: '\u2013',
    mdash: '\u2014',
    lsquo: '\u2018',
    rsquo: '\u2019',
    ldquo: '\u201c',
    rdquo: '\u201d',
    laquo: '\u00ab',
    raquo: '\u00bb',
    bull: '\u2022',
    middot: '\u00b7',
    euro: '\u20ac',
    yen: '\u00a5',
};

/** Decode named and numeric HTML entities in one pass; unknown ones stay as written. */
function decodeEntities(text: string): string {
    return text.replace(
        /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,8}));/g,
        (match, dec?: string, hex?: string, name?: string) => {
            if (name) return NAMED_ENTITIES[name] ?? match;
            const code = dec ? parseInt(dec, 10) : parseInt(hex ?? '', 16);
            if (
                !Number.isInteger(code) ||
                code > 0x10ffff ||
                (code < 0x20 && ![0x09, 0x0a, 0x0d].includes(code)) ||
                (code >= 0xd800 && code <= 0xdfff)
            ) {
                return match;
            }
            return String.fromCodePoint(code);
        }
    );
}

const TAG = /<\/?[a-zA-Z!](?:"[^"]*"|'[^']*'|[^>"'])*>/g;
const SAFE_HREF = /^(?:https?:\/\/|mailto:|tel:|\{\{|%)/i;

/**
 * Turn an HTML (possibly entity-escaped) template into readable plain text.
 * Placeholders such as {{name}} or %s are kept. The result never contains
 * markup: tags are removed after decoding, and any tag-looking text that
 * decoding produces is removed too.
 */
export function htmlToText(input: string): string {
    let html = input;
    // Escaped markup (&lt;table&gt;) is decoded first so it can be stripped as markup.
    for (let i = 0; i < 3 && !html.includes('<') && /&lt;/i.test(html); i++) {
        html = decodeEntities(html);
    }
    html = html
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(style|script)\b[\s\S]*?<\/\1\s*>/gi, '')
        .replace(
            /<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/a\s*>/gi,
            (_m, attrs: string, inner: string) => {
                const href =
                    /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
                        attrs
                    );
                const url = decodeEntities(
                    (href?.[1] ?? href?.[2] ?? href?.[3] ?? '').trim()
                );
                const label = inner.replace(TAG, '').trim();
                if (!SAFE_HREF.test(url) || url === decodeEntities(label)) {
                    return inner;
                }
                return `${inner} (${url})`;
            }
        )
        .replace(
            /<\/?(?:br|p|div|tr|li|ul|ol|table|thead|tbody|tfoot|h[1-6]|hr|blockquote|section|header|footer)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi,
            '\n'
        )
        .replace(/<\/?(?:td|th)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi, ' ')
        .replace(TAG, '');
    return decodeEntities(html)
        .replace(TAG, '')
        .replace(/[ \t\u00a0\u200b]+/g, ' ')
        .split('\n')
        .map((line) => line.trim())
        .join('\n')
        .replace(/\n{2,}/g, '\n')
        .trim();
}

const HTML_FIELDS = new Set(['email_template']);

/** Real newlines: CRLF/CR and literal backslash-n sequences become "\n". */
function normalizeNewlines(text: string): string {
    return text.replace(/\\r\\n|\\n|\\r/g, '\n').replace(/\r\n?/g, '\n');
}

function capText(text: string, max: number, what: string): string {
    return text.length > max
        ? `${text.slice(0, max)}\n...[${what} truncated, +${text.length - max} chars]`
        : text;
}

/**
 * Plain-text field: decode entities only. "<Download Link PLACEHOLDER>" is a
 * placeholder, not markup, so nothing is stripped.
 */
export function decodeText(input: string): string {
    return normalizeNewlines(decodeEntities(input));
}

/**
 * Settings and policy configuration: every string has its HTML entities
 * decoded so placeholders and non-ASCII text are readable. Only fields that
 * really hold HTML (`email_template`) are reduced to text and renamed
 * `email_body_text`. Strings are kept whole up to MAX_TEMPLATE_TEXT_CHARS.
 */
export function compactReadable(value: unknown, depth = 0): unknown {
    if (typeof value === 'string') {
        return capText(decodeText(value), MAX_TEMPLATE_TEXT_CHARS, 'text');
    }
    if (Array.isArray(value)) {
        if (depth >= MAX_DEPTH) return `[array of ${value.length}]`;
        const items = value
            .slice(0, MAX_ARRAY_ITEMS)
            .map((item) => compactReadable(item, depth + 1));
        if (value.length > MAX_ARRAY_ITEMS) {
            items.push(`...[+${value.length - MAX_ARRAY_ITEMS} more]`);
        }
        return items;
    }
    if (isRecord(value)) {
        if (depth >= MAX_DEPTH) return '[object]';
        return Object.fromEntries(
            Object.entries(value).map(([k, v]): [string, unknown] => {
                if (typeof v === 'string' && HTML_FIELDS.has(k)) {
                    return [
                        k === 'email_template' ? 'email_body_text' : k,
                        capText(
                            htmlToText(v),
                            MAX_TEMPLATE_TEXT_CHARS,
                            'template text'
                        ),
                    ];
                }
                return [k, compactReadable(v, depth + 1)];
            })
        );
    }
    return value;
}

interface SbmMeta {
    limit?: number;
    offset?: number;
    next?: string | null;
    previous?: string | null;
    total_count?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Bound long strings, wide arrays and deep nesting without changing the shape. */
export function shrink(value: unknown, depth = 0): unknown {
    if (typeof value === 'string') {
        return value.length > MAX_STRING_CHARS
            ? `${value.slice(0, MAX_STRING_CHARS)}...[+${value.length - MAX_STRING_CHARS} chars]`
            : value;
    }
    if (Array.isArray(value)) {
        if (depth >= MAX_DEPTH) return `[array of ${value.length}]`;
        const items = value
            .slice(0, MAX_ARRAY_ITEMS)
            .map((item) => shrink(item, depth + 1));
        if (value.length > MAX_ARRAY_ITEMS) {
            items.push(`...[+${value.length - MAX_ARRAY_ITEMS} more]`);
        }
        return items;
    }
    if (isRecord(value)) {
        if (depth >= MAX_DEPTH) return '[object]';
        return Object.fromEntries(
            Object.entries(value).map(([k, v]) => [k, shrink(v, depth + 1)])
        );
    }
    return value;
}

/**
 * Normalize the Tastypie `{ meta, objects }` envelope to
 * `{ total, limit, offset, hasMore, items }`. Other shapes are returned
 * bounded but otherwise as-is (a single record, a bare array, settings).
 */
export function compact(raw: unknown): unknown {
    if (isRecord(raw) && Array.isArray(raw.objects)) {
        const meta = (isRecord(raw.meta) ? raw.meta : {}) as SbmMeta;
        const items = raw.objects.map((item) => shrink(item, 1));
        const offset = Number(meta.offset ?? 0);
        const total = meta.total_count;
        return {
            total,
            limit: meta.limit,
            offset,
            hasMore:
                meta.next != null && meta.next !== ''
                    ? true
                    : typeof total === 'number'
                      ? offset + items.length < total
                      : false,
            items,
        };
    }
    return shrink(raw);
}

/** Serialize a compacted result, cutting at MAX_RESULT_CHARS with an explicit flag. */
export function serialize(value: unknown): string {
    const text = JSON.stringify(value ?? null);
    if (text.length <= MAX_RESULT_CHARS) return text;
    return JSON.stringify({
        truncated: true,
        note: `Result was ${text.length} characters and was cut at ${MAX_RESULT_CHARS}. Narrow the filters or lower limit/offset and call again.`,
        partial: text.slice(0, MAX_RESULT_CHARS),
    });
}
