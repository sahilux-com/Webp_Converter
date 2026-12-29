// One JSON line per download-API request, so a failed link can be traced.
//  - hosted: stdout/stderr, which Vercel shows under the project's Logs tab.
//  - local:  the terminal plus logs/downloader.log (git-ignored).
// Every line has a short `ref`, which the UI also shows next to the error.
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const LOG_FILE = path.join(process.cwd(), 'logs', 'downloader.log');
const MAX_DETAIL = 2000;

const REASONS = [
    ['bot_check', /confirm you.re not a bot/i],
    ['rate_limited', /rate-limit reached|HTTP Error 429|too many requests/i],
    ['login_required', /login required|sign in|log in|cookies/i],
    ['private', /private video|is private|not authorized/i],
    ['geo_blocked', /not available (in|from) your (country|location)|geo.?restrict/i],
    ['format_unavailable', /requested format is not available|no video formats/i],
    ['forbidden', /HTTP Error 403/i],
    ['unavailable', /video (is )?unavailable|not available|HTTP Error 404|no longer available|been removed/i],
    ['network', /timed out|connection|resolve|proxy|SSL/i],
];

/** Short, searchable category for yt-dlp's raw error output. */
export const classifyFailure = (stderr) => {
    // Warnings can mention unrelated trouble, so only the errors count.
    const errors = stderr.split('\n').filter(l => l.startsWith('ERROR:')).join('\n');
    return REASONS.find(([, pattern]) => pattern.test(errors))?.[0] ?? 'extraction_failed';
};

/** The link without tracking parameters; YouTube's `v` is the only one that matters. */
const cleanUrl = (raw) => {
    const url = new URL(raw);
    const id = url.searchParams.get('v');
    return `${url.origin}${url.pathname}${id ? `?v=${encodeURIComponent(id)}` : ''}`;
};

const write = (mode, entry) => {
    const line = JSON.stringify(entry);
    if (entry.outcome === 'error') console.error(line);
    else console.log(line);
    if (mode !== 'local') return;
    mkdir(path.dirname(LOG_FILE), { recursive: true })
        .then(() => appendFile(LOG_FILE, `${line}\n`))
        .catch(err => console.error('[downloader] could not write the log file:', err.message));
};

export const createRequestLog = (mode, action) => {
    const startedAt = Date.now();
    const ref = randomUUID().slice(0, 8);
    const fields = {};
    const finish = (outcome, extra) => write(mode, {
        time: new Date().toISOString(),
        source: 'downloader',
        ref, mode, action, outcome,
        ...fields, ...extra,
        durationMs: Date.now() - startedAt,
    });

    return {
        ref,
        /** Remember the link once it has passed validation. */
        link: ({ url, platform }) => Object.assign(fields, { platform: platform.id, url: cleanUrl(url) }),
        add: (extra) => Object.assign(fields, extra),
        ok: (extra) => finish('ok', extra),
        cancelled: () => finish('cancelled'),
        error: (err) => finish('error', {
            status: err.status ?? 500,
            reason: err.reason ?? (err.status ? 'rejected' : 'server_error'),
            message: err.message,
            // yt-dlp's own words, or the stack for bugs on our side.
            detail: (err.detail ?? (err.status ? undefined : err.stack))?.trim().slice(-MAX_DETAIL),
        }),
    };
};
