// Runs during the Vercel build: bundles the binaries that the hosted Download
// tab runs (see vercel.json and server/downloader.js).
import { createHash } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

// The latest yt-dlp on every deploy keeps up with site changes.
const YT_DLP = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';
// ffmpeg only joins streams, so a pinned static build is fine.
const FFMPEG = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-linux-x64.gz';
const FFMPEG_SHA256 = 'bfe8a8fc511530457b528c48d77b5737527b504a3797a9bc4866aeca69c2dffa';

const download = async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not download ${url}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
};

const save = async (name, data) => {
    await writeFile(`bin/${name}`, data);
    await chmod(`bin/${name}`, 0o755);
    console.log(`Bundled bin/${name}`);
};

await mkdir('bin', { recursive: true });
const [ytDlp, ffmpeg] = await Promise.all([download(YT_DLP), download(FFMPEG)]);
if (createHash('sha256').update(ffmpeg).digest('hex') !== FFMPEG_SHA256) {
    throw new Error('The ffmpeg download does not match its checksum.');
}
await save('yt-dlp', ytDlp);
await save('ffmpeg', gunzipSync(ffmpeg));
