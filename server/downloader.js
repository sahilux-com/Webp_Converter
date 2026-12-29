// API behind the Download tab. It shells out to yt-dlp
// (https://github.com/yt-dlp/yt-dlp), which does the actual extraction.
//
// It runs in two modes:
//  - local:  mounted into the Vite dev/preview server (vite.config.js). Uses
//            yt-dlp + ffmpeg from the machine, download jobs with progress.
//  - hosted: Vercel functions in api/downloader/. Stateless and without
//            ffmpeg, so it streams a ready-made single-file MP4 straight
//            through to the browser instead of merging separate streams.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, createReadStream, existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyFailure, createRequestLog } from './downloadLog.js';

const PREFIX = '/api/downloader';
const BUNDLED_YT_DLP = path.join(process.cwd(), 'bin', 'yt-dlp');
const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_JOBS = 3;
const INFO_TIMEOUT_MS = 60 * 1000;

const PLATFORMS = [
    { id: 'youtube', label: 'YouTube', hosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'] },
    { id: 'twitter', label: 'X / Twitter', hosts: ['twitter.com', 'x.com', 't.co'] },
    { id: 'pinterest', label: 'Pinterest', hosts: ['pinterest.com', 'pin.it'] },
    { id: 'instagram', label: 'Instagram', hosts: ['instagram.com', 'instagr.am'] },
];

const QUALITIES = ['best', '1080', '720', '480', '360', 'audio'];

const jobs = new Map();

let ytDlpPath;
/** YT_DLP_PATH, else the binary bundled with a hosted deploy, else the PATH. */
const resolveYtDlp = () => {
    if (ytDlpPath) return ytDlpPath;
    if (process.env.YT_DLP_PATH) {
        ytDlpPath = process.env.YT_DLP_PATH;
    } else if (existsSync(BUNDLED_YT_DLP)) {
        ytDlpPath = BUNDLED_YT_DLP;
        try {
            accessSync(BUNDLED_YT_DLP, constants.X_OK);
        } catch {
            // The bundle is read-only; run an executable copy from the temp dir.
            ytDlpPath = path.join(tmpdir(), 'yt-dlp');
            copyFileSync(BUNDLED_YT_DLP, ytDlpPath);
            chmodSync(ytDlpPath, 0o755);
        }
    } else {
        ytDlpPath = 'yt-dlp';
    }
    return ytDlpPath;
};

// Warnings stay on: they only reach the log, and often name the real cause.
const BASE_ARGS = ['--no-playlist', '--no-cache-dir'];
// yt-dlp needs a JavaScript runtime to see all YouTube formats. Without one the
// single-file MP4 that hosted mode relies on is missing. Only for the bundled
// binary, because older local installs do not know the option.
if (!process.env.YT_DLP_PATH && existsSync(BUNDLED_YT_DLP)) {
    BASE_ARGS.push('--js-runtimes', `node:${process.execPath}`);
}

class HttpError extends Error {
    /** `reason` and `detail` are for the log only and never reach the browser. */
    constructor(status, message, { reason, detail } = {}) {
        super(message);
        this.status = status;
        this.reason = reason;
        this.detail = detail;
    }
}

/** Only https links on the supported sites ever reach yt-dlp. */
export const parseSupportedUrl = (raw) => {
    let url;
    try {
        url = new URL(String(raw ?? '').trim());
    } catch {
        throw new HttpError(400, 'That does not look like a valid link.');
    }
    if (url.protocol === 'http:') url.protocol = 'https:';
    if (url.protocol !== 'https:') throw new HttpError(400, 'Only https links are supported.');

    const host = url.hostname.toLowerCase();
    const platform = PLATFORMS.find(p =>
        // Pinterest uses country domains (pinterest.co.uk, in.pinterest.com, ...).
        p.id === 'pinterest'
            ? /(^|\.)pinterest\.[a-z.]{2,6}$/.test(host) || host === 'pin.it'
            : p.hosts.some(h => host === h || host.endsWith(`.${h}`))
    );
    if (!platform) {
        throw new HttpError(400, 'Only YouTube, X/Twitter, Pinterest and Instagram links are supported.');
    }
    return { url: url.toString(), platform };
};

const runYtDlp = (args, { timeoutMs } = {}) =>
    new Promise((resolve, reject) => {
        const child = spawn(resolveYtDlp(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = timeoutMs && setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        child.on('error', reject);
        child.on('close', code => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr, timedOut });
        });
    });

const missingToolError = (err) =>
    err?.code === 'ENOENT'
        ? new HttpError(503, 'yt-dlp is not available on the server.', { reason: 'yt_dlp_missing', detail: err.message })
        : err;

/** Last "ERROR: ..." line of yt-dlp's output, which is the human-readable cause. */
const describeFailure = (stderr) => {
    const lines = stderr.split('\n').map(l => l.trim()).filter(Boolean);
    const line = lines.reverse().find(l => l.startsWith('ERROR:')) ?? lines[0] ?? 'yt-dlp failed.';
    if (/confirm you.re not a bot|login required|rate-limit reached/i.test(line)) {
        return 'This site is refusing requests from the server right now (it asks for a sign-in). Try again later.';
    }
    return line.replace(/^ERROR:\s*/, '').replace(/^\[[^\]]+\]\s*/, '').slice(0, 300);
};

const extractionError = (stderr) =>
    new HttpError(422, describeFailure(stderr), { reason: classifyFailure(stderr), detail: stderr });

/** Formats that already hold video and audio in one plain http(s) file. */
const isDirectFormat = (f) =>
    f.vcodec !== 'none' && f.acodec !== 'none' && /^https?$/.test(f.protocol ?? '');

const getInfo = async (rawUrl, log, { direct = false } = {}) => {
    const { url, platform } = parseSupportedUrl(rawUrl);
    log.link({ url, platform });
    let result;
    try {
        result = await runYtDlp(['-J', ...BASE_ARGS, '--', url], { timeoutMs: INFO_TIMEOUT_MS });
    } catch (err) {
        throw missingToolError(err);
    }
    if (result.timedOut) {
        throw new HttpError(504, 'The site took too long to respond. Try again.', { reason: 'timeout', detail: result.stderr });
    }
    if (result.code !== 0) throw extractionError(result.stderr);

    let data = JSON.parse(result.stdout);
    // Some links (e.g. a tweet with several clips) come back as a playlist.
    if (data._type === 'playlist' && data.entries?.length) data = data.entries[0];

    const heights = [...new Set(
        (data.formats ?? [])
            .filter(f => (direct ? isDirectFormat(f) : f.vcodec && f.vcodec !== 'none') && f.height)
            .map(f => f.height)
    )].sort((a, b) => b - a);

    return {
        url,
        platform: platform.id,
        platformLabel: platform.label,
        title: data.title ?? 'Untitled',
        uploader: data.uploader ?? data.channel ?? null,
        duration: data.duration ?? null,
        thumbnail: data.thumbnail ?? null,
        maxHeight: heights[0] ?? data.height ?? null,
    };
};

const formatArgs = (quality) => {
    if (quality === 'audio') return ['-x', '--audio-format', 'mp3', '--audio-quality', '0'];
    // Prefer H.264/AAC so the merged MP4 plays everywhere without re-encoding.
    const sort = quality === 'best' ? 'vcodec:h264,res,acodec:m4a' : `res:${quality},vcodec:h264,acodec:m4a`;
    return ['-f', 'bv*+ba/b', '-S', sort, '--merge-output-format', 'mp4'];
};

const publicJob = (job) => ({
    id: job.id,
    status: job.status,
    progress: job.progress,
    filename: job.filename,
    size: job.size,
    error: job.error,
    ref: job.ref,
});

const removeJob = async (job) => {
    jobs.delete(job.id);
    clearTimeout(job.expiry);
    job.child?.kill('SIGKILL');
    await rm(job.dir, { recursive: true, force: true });
};

const startJob = async ({ url: rawUrl, quality = 'best' }, log) => {
    const { url, platform } = parseSupportedUrl(rawUrl);
    log.link({ url, platform });
    log.add({ quality });
    if (!QUALITIES.includes(quality)) throw new HttpError(400, 'Unknown quality option.');
    const active = [...jobs.values()].filter(j => j.status === 'downloading' || j.status === 'processing');
    if (active.length >= MAX_ACTIVE_JOBS) throw new HttpError(429, 'Too many downloads in progress. Wait for one to finish.');

    const dir = await mkdtemp(path.join(tmpdir(), 'media-studio-dl-'));
    const job = { id: randomUUID(), ref: log.ref, dir, status: 'downloading', progress: 0, filename: null, size: null, error: null };
    jobs.set(job.id, job);
    job.expiry = setTimeout(() => removeJob(job), JOB_TTL_MS);
    job.expiry.unref();

    const child = spawn(resolveYtDlp(), [
        ...formatArgs(quality),
        ...BASE_ARGS, '--newline',
        '--progress-template', 'download:PROGRESS %(progress._percent_str)s',
        '--trim-filenames', '120',
        '-o', path.join(dir, '%(title)s.%(ext)s'),
        '--', url,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    job.child = child;

    let stderr = '';
    let buffered = '';
    child.stderr.on('data', d => { stderr += d; });
    child.stdout.on('data', chunk => {
        buffered += chunk;
        const lines = buffered.split('\n');
        buffered = lines.pop();
        for (const line of lines) {
            const match = line.match(/^PROGRESS\s+([\d.]+)%/);
            if (match) job.progress = Math.round(parseFloat(match[1]));
            // Merging / audio extraction happens after the streams are fetched.
            else if (/^\[(Merger|ExtractAudio|VideoRemuxer|VideoConvertor)\]/.test(line)) job.status = 'processing';
        }
    });
    const failJob = (err) => {
        job.status = 'error';
        job.error = err.message;
        log.error(err);
    };
    child.on('error', err => failJob(missingToolError(err)));
    child.on('close', async code => {
        job.child = null;
        if (job.status === 'error') return;
        if (!jobs.has(job.id)) {
            log.cancelled();
            return;
        }
        if (code !== 0) {
            failJob(extractionError(stderr));
            return;
        }
        const files = (await readdir(dir)).filter(f => !/\.(part|ytdl|temp)$/.test(f));
        if (!files.length) {
            failJob(new HttpError(422, 'yt-dlp finished without producing a file.', { reason: 'no_file', detail: stderr }));
            return;
        }
        job.filename = files[0];
        job.size = (await stat(path.join(dir, files[0]))).size;
        job.progress = 100;
        job.status = 'done';
        log.ok({ size: job.size });
    });

    return publicJob(job);
};

/**
 * Hosted mode: pipe one ready-made file from the source site to the browser.
 * Nothing is stored and no ffmpeg is needed, so it fits a serverless function.
 */
const streamDirect = (req, res, query, log) =>
    new Promise((resolve, reject) => {
        const { url, platform } = parseSupportedUrl(query.get('url'));
        const quality = query.get('quality') || 'best';
        log.link({ url, platform });
        log.add({ quality });
        if (!QUALITIES.includes(quality) || quality === 'audio') {
            throw new HttpError(400, 'Unknown quality option.');
        }
        const cap = quality === 'best' ? '' : `[height<=${quality}]`;
        const selector = [
            `b${cap}[protocol^=http][ext=mp4]`, `b${cap}[protocol^=http]`, `b${cap}`,
            'b[protocol^=http][ext=mp4]', 'b',
        ].join('/');
        const name = (query.get('name') || 'video')
            .replace(/[\\/:*?"<>|]|\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'video';

        const child = spawn(resolveYtDlp(), ['-f', selector, ...BASE_ARGS, '-q', '-o', '-', '--', url], {
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderr = '';
        let started = false;
        let cancelled = false;
        child.stderr.on('data', d => { stderr += d; });
        child.on('error', err => reject(missingToolError(err)));
        // Headers wait for the first bytes, so a failed extraction is still a clean error.
        child.stdout.once('data', first => {
            started = true;
            const fallback = name.replace(/[^\x20-\x7e]/g, '_');
            res.statusCode = 200;
            res.setHeader('Content-Type', 'video/mp4');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="${fallback}.mp4"; filename*=UTF-8''${encodeURIComponent(name)}.mp4`
            );
            res.write(first);
            child.stdout.pipe(res);
        });
        child.on('close', code => {
            if (cancelled) {
                log.cancelled();
                resolve();
            } else if (started) {
                // A broken transfer must not look like a complete file.
                if (code !== 0) {
                    res.destroy();
                    log.error(new HttpError(502, 'The transfer broke off part-way.', { reason: 'transfer_failed', detail: stderr }));
                } else {
                    log.ok();
                }
                resolve();
            } else {
                reject(code === 0
                    ? new HttpError(422, 'No downloadable video was found.', { reason: 'no_file', detail: stderr })
                    : extractionError(stderr));
            }
        });
        res.on('close', () => {
            // Closed while yt-dlp was still running: the browser went away.
            if (child.exitCode === null && !res.writableFinished) cancelled = true;
            child.kill('SIGKILL');
        });
    });

const readJson = (req) =>
    new Promise((resolve, reject) => {
        // Vercel's Node helpers have already consumed and parsed the body.
        if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
            resolve(req.body);
            return;
        }
        if (!/^application\/json/i.test(req.headers['content-type'] ?? '')) {
            reject(new HttpError(415, 'Expected a JSON body.'));
            return;
        }
        let body = '';
        req.on('data', chunk => {
            body += chunk;
            if (body.length > 10_000) reject(new HttpError(413, 'Request too large.'));
        });
        req.on('end', () => {
            try {
                resolve(JSON.parse(body || '{}'));
            } catch {
                reject(new HttpError(400, 'Invalid JSON.'));
            }
        });
        req.on('error', reject);
    });

const sendJson = (res, status, payload) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(payload));
};

const sendFile = (res, job) => {
    const fallback = job.filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', job.size);
    res.setHeader(
        'Content-Disposition',
        `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(job.filename)}`
    );
    createReadStream(path.join(job.dir, job.filename)).pipe(res);
};

/** Other websites must not be able to drive this API from the user's browser. */
const isSameOrigin = (req) => {
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') return false;
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
        return new URL(origin).host === req.headers.host;
    } catch {
        return false;
    }
};

const health = async (res, mode) => {
    const log = createRequestLog(mode, 'health');
    try {
        const { code, stdout, stderr } = await runYtDlp(['--version'], { timeoutMs: 15_000 });
        if (code !== 0) log.error(new HttpError(503, 'yt-dlp does not run.', { reason: 'yt_dlp_broken', detail: stderr }));
        return sendJson(res, 200, { ok: code === 0, mode, version: stdout.trim() || null });
    } catch (err) {
        log.error(missingToolError(err));
        return sendJson(res, 200, { ok: false, mode, version: null });
    }
};

/** Runs one API action; whatever it throws is logged and answered with the log ref. */
const logged = async (res, mode, action, run) => {
    const log = createRequestLog(mode, action);
    try {
        await run(log);
    } catch (err) {
        log.error(err);
        fail(res, err, log.ref);
    }
};

const sendInfo = async (res, log, rawUrl, options) => {
    const info = await getInfo(rawUrl, log, options);
    log.ok({ maxHeight: info.maxHeight });
    sendJson(res, 200, info);
};

const route = async (req, res, pathname) => {
    if (!isSameOrigin(req)) throw new HttpError(403, 'Cross-origin requests are not allowed.');

    if (pathname === '/health' && req.method === 'GET') return health(res, 'local');
    if (pathname === '/info' && req.method === 'POST') {
        return logged(res, 'local', 'info', async log => sendInfo(res, log, (await readJson(req)).url));
    }
    if (pathname === '/jobs' && req.method === 'POST') {
        return logged(res, 'local', 'download', async log => sendJson(res, 202, await startJob(await readJson(req), log)));
    }

    const match = pathname.match(/^\/jobs\/([0-9a-f-]{36})(\/file)?$/);
    if (match) {
        const job = jobs.get(match[1]);
        if (!job) throw new HttpError(404, 'That download has expired. Start it again.');
        if (match[2] && req.method === 'GET') {
            if (job.status !== 'done') throw new HttpError(409, 'The file is not ready yet.');
            return sendFile(res, job);
        }
        if (!match[2] && req.method === 'GET') return sendJson(res, 200, publicJob(job));
        if (!match[2] && req.method === 'DELETE') {
            await removeJob(job);
            return sendJson(res, 200, { ok: true });
        }
    }
    throw new HttpError(404, 'Not found.');
};

const hostedRoute = async (req, res, pathname, query) => {
    if (!isSameOrigin(req)) throw new HttpError(403, 'Cross-origin requests are not allowed.');

    if (pathname === '/health' && req.method === 'GET') return health(res, 'hosted');
    if (pathname === '/info' && (req.method === 'POST' || req.method === 'GET')) {
        return logged(res, 'hosted', 'info', async log => {
            const url = req.method === 'POST' ? (await readJson(req)).url : query.get('url');
            await sendInfo(res, log, url, { direct: true });
        });
    }
    if (pathname === '/file' && req.method === 'GET') {
        return logged(res, 'hosted', 'download', log => streamDirect(req, res, query, log));
    }
    throw new HttpError(404, 'Not found.');
};

const fail = (res, err, ref) => {
    // With a ref the error is already in the log.
    if (!err.status && !ref) console.error('[downloader]', err);
    if (res.headersSent) res.destroy();
    else sendJson(res, err.status ?? 500, { error: err.status ? err.message : 'Something went wrong on the server.', ref });
};

/** Entry point for the Vercel functions in api/downloader/. */
export const hostedHandler = (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    return hostedRoute(req, res, pathname.slice(PREFIX.length), searchParams).catch(err => fail(res, err));
};

/** Connect-style middleware; everything outside /api/downloader falls through. */
export const downloaderMiddleware = (req, res, next) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) {
        next();
        return;
    }
    route(req, res, pathname.slice(PREFIX.length)).catch(err => fail(res, err));
};

/** Vite plugin: serves the API from `npm run dev` and `npm run preview`. */
export const downloaderPlugin = () => ({
    name: 'media-studio-downloader',
    configureServer(server) {
        server.middlewares.use(downloaderMiddleware);
    },
    configurePreviewServer(server) {
        server.middlewares.use(downloaderMiddleware);
    },
});

process.once('exit', () => {
    for (const job of jobs.values()) job.child?.kill('SIGKILL');
});
