// API behind the Download tab. It shells out to yt-dlp
// (https://github.com/yt-dlp/yt-dlp), which does the actual extraction.
//
// It runs in two modes:
//  - local:  mounted into the Vite dev/preview server (vite.config.js). Uses
//            yt-dlp + ffmpeg from the machine, download jobs with progress.
//  - hosted: Vercel functions in api/downloader/. Stateless, so it streams the
//            video straight through to the browser. When the best quality comes
//            as separate video and audio, ffmpeg joins them on the way.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, createReadStream, existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyFailure, createRequestLog } from './downloadLog.js';
import { availableResolutions, pickFormats, resolutionOf } from './formats.js';

const PREFIX = '/api/downloader';
const BUNDLED_YT_DLP = path.join(process.cwd(), 'bin', 'yt-dlp');
const BUNDLED_FFMPEG = path.join(process.cwd(), 'bin', 'ffmpeg');
const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_JOBS = 3;
const INFO_TIMEOUT_MS = 60 * 1000;

const PLATFORMS = [
    { id: 'youtube', label: 'YouTube', hosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'] },
    { id: 'twitter', label: 'X / Twitter', hosts: ['twitter.com', 'x.com', 't.co'] },
    { id: 'pinterest', label: 'Pinterest', hosts: ['pinterest.com', 'pin.it'] },
    { id: 'instagram', label: 'Instagram', hosts: ['instagram.com', 'instagr.am'] },
];

const QUALITIES = ['best', '2160', '1440', '1080', '720', '480', '360', 'audio'];

const jobs = new Map();

/** The bundle can lose its executable bit and is read-only; then use a copy in the temp dir. */
const executable = (file) => {
    try {
        accessSync(file, constants.X_OK);
        return file;
    } catch {
        const copy = path.join(tmpdir(), path.basename(file));
        copyFileSync(file, copy);
        chmodSync(copy, 0o755);
        return copy;
    }
};

let ytDlpPath;
/** YT_DLP_PATH, else the binary bundled with a hosted deploy, else the PATH. */
const resolveYtDlp = () => {
    ytDlpPath ??= process.env.YT_DLP_PATH
        || (existsSync(BUNDLED_YT_DLP) ? executable(BUNDLED_YT_DLP) : 'yt-dlp');
    return ytDlpPath;
};

let ffmpegPath;
/** Hosted mode only: FFMPEG_PATH or the bundled binary; null means no joining. */
const resolveFfmpeg = () => {
    if (ffmpegPath === undefined) {
        ffmpegPath = process.env.FFMPEG_PATH
            || (existsSync(BUNDLED_FFMPEG) ? executable(BUNDLED_FFMPEG) : null);
    }
    return ffmpegPath;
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

// The standalone yt-dlp binary runs itself in a second process, which survives
// when only the first is killed. A group of their own lets both be stopped.
const canKillGroup = process.platform !== 'win32';
const spawnGroup = (command, args, options) => spawn(command, args, { ...options, detached: canKillGroup });
const killGroup = (child) => {
    if (!child.pid) return;
    try {
        if (canKillGroup) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
    } catch {
        // Already gone.
    }
};

const runYtDlp = (args, { timeoutMs } = {}) =>
    new Promise((resolve, reject) => {
        const child = spawnGroup(resolveYtDlp(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const timer = timeoutMs && setTimeout(() => {
            timedOut = true;
            killGroup(child);
        }, timeoutMs);
        child.stdout.setEncoding('utf8');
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
const describeFailure = (stderr, hosted) => {
    const lines = stderr.split('\n').map(l => l.trim()).filter(Boolean);
    const line = lines.reverse().find(l => l.startsWith('ERROR:')) ?? lines[0] ?? 'yt-dlp failed.';
    if (/confirm you.re not a bot|login required|rate-limit reached/i.test(line)) {
        // YouTube blocks cloud servers by address, so waiting is not much of an answer.
        if (hosted && line.startsWith('ERROR: [youtube')) {
            return 'YouTube is blocking this website\'s server right now, so your link is probably fine. '
                + 'YouTube downloads work best when you run the app on your own computer (the README has the steps).';
        }
        return 'This site is refusing requests from the server right now (it asks for a sign-in). Try again later.';
    }
    return line.replace(/^ERROR:\s*/, '').replace(/^\[[^\]]+\]\s*/, '').slice(0, 300);
};

const extractionError = (stderr, hosted = false) =>
    new HttpError(422, describeFailure(stderr, hosted), { reason: classifyFailure(stderr), detail: stderr });

/** One extraction; returns yt-dlp's description of the video and its formats. */
const extract = async (url, hosted) => {
    let result;
    try {
        result = await runYtDlp(['-J', ...BASE_ARGS, '--', url], { timeoutMs: INFO_TIMEOUT_MS });
    } catch (err) {
        throw missingToolError(err);
    }
    if (result.timedOut) {
        throw new HttpError(504, 'The site took too long to respond. Try again.', { reason: 'timeout', detail: result.stderr });
    }
    if (result.code !== 0) throw extractionError(result.stderr, hosted);

    const data = JSON.parse(result.stdout);
    // Some links (e.g. a tweet with several clips) come back as a playlist.
    return data._type === 'playlist' && data.entries?.length ? data.entries[0] : data;
};

const getInfo = async (rawUrl, log, { direct = false } = {}) => {
    const { url, platform } = parseSupportedUrl(rawUrl);
    log.link({ url, platform });
    const data = await extract(url, direct);
    const formats = data.formats ?? [];
    const heights = direct
        ? availableResolutions(formats, Boolean(resolveFfmpeg()))
        : formats.filter(f => f.vcodec && f.vcodec !== 'none' && f.height).map(resolutionOf).sort((a, b) => b - a);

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
    // Resolution first, then H.264/AAC, which plays everywhere without re-encoding.
    const sort = quality === 'best' ? 'res,vcodec:h264,acodec:m4a' : `res:${quality},vcodec:h264,acodec:m4a`;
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
 * Hosted mode: pipe the video from the source site to the browser. Nothing is
 * stored, so the length of a video is not limited by the function's disk.
 */
const streamVideo = async (res, query, log) => {
    const { url, platform } = parseSupportedUrl(query.get('url'));
    const quality = query.get('quality') || 'best';
    log.link({ url, platform });
    log.add({ quality });
    if (!QUALITIES.includes(quality) || quality === 'audio') throw new HttpError(400, 'Unknown quality option.');
    const name = (query.get('name') || 'video')
        .replace(/[\\/:*?"<>|]|\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'video';

    const children = [];
    let cancelled = false;
    let finished = false;
    // Only what is still running: the id of a finished process can be reused.
    const killAll = () => children.filter(c => c.exitCode === null && c.signalCode === null)
        .forEach(killGroup);
    res.on('close', () => {
        // Closed before the end was sent: the browser went away.
        if (!finished) cancelled = true;
        killAll();
    });

    const dir = await mkdtemp(path.join(tmpdir(), 'media-studio-dl-'));
    try {
        const info = await extract(url, true);
        if (cancelled) {
            log.cancelled();
            return;
        }
        const picked = pickFormats(info.formats ?? [], quality, Boolean(resolveFfmpeg()));
        // 'b' covers sites that only offer a segmented stream.
        const ids = picked.length ? picked.map(f => f.format_id) : ['b'];
        log.add({ formats: ids.join('+'), height: picked[0] ? resolutionOf(picked[0]) : null });

        // Reusing the extraction keeps it at one per download, however many streams there are.
        const infoFile = path.join(dir, 'info.json');
        await writeFile(infoFile, JSON.stringify(info));

        let stderr = '';
        const exits = [];
        const start = (command, args, stdio) => {
            const child = spawnGroup(command, args, { stdio });
            children.push(child);
            child.stderr.on('data', d => { stderr += d; });
            exits.push(new Promise((resolve, reject) => {
                child.on('error', err => {
                    killAll();
                    reject(err);
                });
                child.on('close', code => {
                    // The others would wait forever for a stream that broke off.
                    if (code !== 0) killAll();
                    resolve(code);
                });
            }));
            return child;
        };

        const sources = ids.map(id => start(
            resolveYtDlp(),
            [...BASE_ARGS, '-q', '-f', id, '--load-info-json', infoFile, '-o', '-'],
            ['ignore', 'pipe', 'pipe'],
        ));
        let output = sources[0].stdout;
        if (sources.length === 2) {
            const ffmpeg = start(resolveFfmpeg(), [
                '-v', 'error', '-nostdin', '-i', 'pipe:3', '-i', 'pipe:4',
                '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
                // A normal MP4 needs its header rewritten at the end, which a stream cannot do.
                '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
            ], ['ignore', 'pipe', 'pipe', 'pipe', 'pipe']);
            sources.forEach((source, i) => {
                // A closed pipe is reported through the exit codes.
                ffmpeg.stdio[i + 3].on('error', () => {});
                source.stdout.pipe(ffmpeg.stdio[i + 3]);
            });
            output = ffmpeg.stdout;
        }

        // Headers wait for the first bytes, so a failed start is still a clean error.
        output.once('data', first => {
            const fallback = name.replace(/[^\x20-\x7e]/g, '_');
            res.statusCode = 200;
            res.setHeader('Content-Type', 'video/mp4');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader(
                'Content-Disposition',
                `attachment; filename="${fallback}.mp4"; filename*=UTF-8''${encodeURIComponent(name)}.mp4`
            );
            res.write(first);
            output.pipe(res, { end: false });
        });

        const codes = await Promise.all(exits).catch(err => { throw missingToolError(err); });
        if (cancelled) {
            log.cancelled();
        } else if (codes.some(code => code !== 0)) {
            if (!res.headersSent) throw extractionError(stderr, true);
            throw new HttpError(502, 'The transfer broke off part-way.', { reason: 'transfer_failed', detail: stderr });
        } else if (!res.headersSent) {
            throw new HttpError(422, 'No downloadable video was found.', { reason: 'no_file', detail: stderr });
        } else {
            finished = true;
            res.end();
            log.ok();
        }
    } finally {
        killAll();
        await rm(dir, { recursive: true, force: true });
    }
};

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
        return logged(res, 'hosted', 'download', log => streamVideo(res, query, log));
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
