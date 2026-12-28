// Runs during the Vercel build: bundles the standalone yt-dlp binary that the
// hosted Download tab runs (see vercel.json and server/downloader.js). Taking
// the latest release on every deploy keeps up with site changes.
import { chmod, mkdir, writeFile } from 'node:fs/promises';

const URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';

const response = await fetch(URL);
if (!response.ok) throw new Error(`Could not download yt-dlp: HTTP ${response.status}`);
await mkdir('bin', { recursive: true });
await writeFile('bin/yt-dlp', Buffer.from(await response.arrayBuffer()));
await chmod('bin/yt-dlp', 0o755);
console.log('Bundled yt-dlp into bin/yt-dlp');
