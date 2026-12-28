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

const BASE_ARGS = ['--no-playlist', '--no-warnings', '--no-cache-dir'];

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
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
        const timer = timeoutMs && setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        child.on('error', reject);
        child.on('close', code => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
    });

const missingToolError = (err) =>
    err?.code === 'ENOENT'
        ? new HttpError(503, 'yt-dlp is not available on the server.')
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

/** Formats that already hold video and audio in one plain http(s) file. */
const isDirectFormat = (f) =>
    f.vcodec !== 'none' && f.acodec !== 'none' && /^https?$/.test(f.protocol ?? '');

const getInfo = async (rawUrl, { direct = false } = {}) => {
    const { url, platform } = parseSupportedUrl(rawUrl);
    let result;
    try {
        result = await runYtDlp(['-J', ...BASE_ARGS, '--', url], { timeoutMs: INFO_TIMEOUT_MS });
    } catch (err) {
        throw missingToolError(err);
    }
    if (result.code !== 0) throw new HttpError(422, describeFailure(result.stderr));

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
});

const removeJob = async (job) => {
    jobs.delete(job.id);
    clearTimeout(job.expiry);
    job.child?.kill('SIGKILL');
    await rm(job.dir, { recursive: true, force: true });
};

const startJob = async ({ url: rawUrl, quality = 'best' }) => {
    const { url } = parseSupportedUrl(rawUrl);
    if (!QUALITIES.includes(quality)) throw new HttpError(400, 'Unknown quality option.');
    const active = [...jobs.values()].filter(j => j.status === 'downloading' || j.status === 'processing');
    if (active.length >= MAX_ACTIVE_JOBS) throw new HttpError(429, 'Too many downloads in progress. Wait for one to finish.');

    const dir = await mkdtemp(path.join(tmpdir(), 'media-studio-dl-'));
    const job = { id: randomUUID(), dir, status: 'downloading', progress: 0, filename: null, size: null, error: null };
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
    child.on('error', err => {
        job.status = 'error';
        job.error = missingToolError(err).message;
    });
    child.on('close', async code => {
        job.child = null;
        if (!jobs.has(job.id) || job.status === 'error') return;
        if (code !== 0) {
            job.status = 'error';
            job.error = describeFailure(stderr);
            return;
        }
        const files = (await readdir(dir)).filter(f => !/\.(part|ytdl|temp)$/.test(f));
        if (!files.length) {
            job.status = 'error';
            job.error = 'yt-dlp finished without producing a file.';
            return;
        }
        job.filename = files[0];
        job.size = (await stat(path.join(dir, files[0]))).size;
        job.progress = 100;
        job.status = 'done';
    });

    return publicJob(job);
};

/**
 * Hosted mode: pipe one ready-made file from the source site to the browser.
 * Nothing is stored and no ffmpeg is needed, so it fits a serverless function.
 */
const streamDirect = (req, res, query) =>
    new Promise((resolve, reject) => {
        const { url } = parseSupportedUrl(query.get('url'));
        const quality = query.get('quality') || 'best';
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
            if (started) {
                // A broken transfer must not look like a complete file.
                if (code !== 0) res.destroy();
                resolve();
            } else {
                reject(new HttpError(422, code === 0 ? 'No downloadable video was found.' : describeFailure(stderr)));
            }
        });
        res.on('close', () => child.kill('SIGKILL'));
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
    try {
        const { code, stdout } = await runYtDlp(['--version'], { timeoutMs: 15_000 });
        return sendJson(res, 200, { ok: code === 0, mode, version: stdout.trim() || null });
    } catch {
        return sendJson(res, 200, { ok: false, mode, version: null });
    }
};

const route = async (req, res, pathname) => {
    if (!isSameOrigin(req)) throw new HttpError(403, 'Cross-origin requests are not allowed.');

    if (pathname === '/health' && req.method === 'GET') return health(res, 'local');
    if (pathname === '/info' && req.method === 'POST') {
        const { url } = await readJson(req);
        return sendJson(res, 200, await getInfo(url));
    }
    if (pathname === '/jobs' && req.method === 'POST') {
        return sendJson(res, 202, await startJob(await readJson(req)));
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
    if (pathname === '/info' && req.method === 'POST') {
        const { url } = await readJson(req);
        return sendJson(res, 200, await getInfo(url, { direct: true }));
    }
    if (pathname === '/info' && req.method === 'GET') {
        return sendJson(res, 200, await getInfo(query.get('url'), { direct: true }));
    }
    if (pathname === '/file' && req.method === 'GET') return streamDirect(req, res, query);
    throw new HttpError(404, 'Not found.');
};

const fail = (res, err) => {
    if (!err.status) console.error('[downloader]', err);
    if (res.headersSent) res.destroy();
    else sendJson(res, err.status ?? 500, { error: err.status ? err.message : 'Something went wrong on the server.' });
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
