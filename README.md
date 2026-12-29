# Media Studio (WebP Converter)

A minimalist, high-performance client-side media converter built with **Vite**, **React 19**, **Tailwind CSS v4** and **shadcn/ui** (New York style, on top of Radix primitives).

![Screenshot](screenshot_placeholder.png)

## Features

- **Images → WebP**: Bulk convert PNG and JPG with a quality slider (HTML5 Canvas).
- **Video → WebM**: Convert MP4 and MOV clips with `MediaRecorder`, with live per-file
  progress. Encoding runs in real time (a 1-minute clip takes about a minute) and one
  clip is processed at a time.
- **SVG Studio**: Paste SVG code, preview it live on a checker/light/dark background,
  and download it as `.svg` or a 2x `.png`. Markup is rendered through a blob URL in an
  `<img>`, so scripts and external references inside pasted SVG stay inert.
- **Video Downloader**: Paste a YouTube, X / Twitter, Pinterest or Instagram link, pick a quality
  (up to the source resolution, or MP3 audio) and save the file. Powered by the open-source
  [yt-dlp](https://github.com/yt-dlp/yt-dlp), run by a small local API inside the Vite server.
- **Drag & Drop**: Intuitive file upload for both images and video.
- **ZIP Download**: Download all converted files in a single archive.
- **Analysis**: See size savings (original vs converted size).
- **Local Only**: Converters run entirely in the browser; the downloader runs on your own machine.

## Getting Started

### Prerequisites

- Node.js 20.19+ or 22.12+
- npm or yarn
- For the **Download** tab only: [yt-dlp](https://github.com/yt-dlp/yt-dlp) and
  [ffmpeg](https://ffmpeg.org/) on your `PATH` (`pip install -U yt-dlp`; `brew install ffmpeg`
  or `apt install ffmpeg`). Set `YT_DLP_PATH` if the binary lives elsewhere.

### Installation

With [Claude Code](https://claude.com/claude-code), clone the repository, open it and type
`/run-local`: it checks the tools, starts the app and helps if a download fails. By hand:

1. Clone the repository:
   ```bash
   git clone <repository-url>
   cd Webp_Converter
   ```

2. Install dependencies:
   ```bash
   npm install
   ```

3. Start the development server:
   ```bash
   npm run dev
   ```

4. Open [http://localhost:5173](http://localhost:5173) in your browser.

## Technology Stack

- **React 19**: UI library
- **Vite**: Build tool
- **Tailwind CSS v4**: Styling
- **shadcn/ui + Radix UI**: Component layer (`components.json`, `src/components/ui`)
- **lucide-react**: Icons
- **sonner**: Toasts
- **JSZip**: Bulk compression
- **Canvas API**: Image and SVG rasterisation
- **MediaRecorder API**: Video re-encoding

## Usage

**Images**
1. Drag PNG or JPG images into the dashed zone.
2. Click **Start Conversion**.
3. Download individual files or use **Download All (ZIP)**.

**Video**
1. Open the **Video** tab and drop MP4 or MOV clips in.
2. Click **Start Encoding** — progress is shown per clip while it plays back.
3. Download the resulting `.webm` files individually or as a ZIP.

Browser support: WebM recording needs Chrome, Edge or Firefox. Safari cannot record
WebM and the tab says so instead of failing silently.

**SVG**
1. Open the **SVG** tab, paste SVG markup (or use **Open** to load a `.svg` file).
2. Check the live preview, switch the backdrop, and fix errors reported under the editor.
3. Name the file and click **Download SVG** (or **PNG** for a 2x raster export).

**Download**
1. Open the **Download** tab and paste a YouTube, X / Twitter, Pinterest or Instagram video link
   (public posts and reels; private or login-only content is not supported).
2. Click **Fetch video**, choose a quality, then **Download MP4** (or **MP3**).
3. The file is fetched by yt-dlp on your machine and handed to the browser when ready.

The API lives in `server/downloader.js` and runs in two modes:

- **Local** (`npm run dev` / `npm run preview`): uses yt-dlp and ffmpeg from your machine,
  merges the best video and audio streams, shows progress and supports MP3.
- **Hosted on Vercel** (`api/downloader/`, `vercel.json`): the build bundles yt-dlp and ffmpeg.
  The functions stream the video straight to the browser and join separate video and audio on
  the way, so YouTube works up to 4K. A download must finish within the 300 second function
  limit, so pick a lower quality for long videos. There is no progress bar and no MP3.
  Some sites, YouTube in particular, often refuse requests coming from cloud servers.

#### Finding out why a link failed

Each fetch and download writes one JSON line with the link, the outcome, a `reason` (such as
`bot_check`, `login_required`, `geo_blocked` or `timeout`) and yt-dlp's original error in
`detail`. The error in the app ends with a `ref`; search the log for it.

- **Local**: `logs/downloader.log`, and the terminal running `npm run dev`.
- **Hosted**: the **Logs** tab of the Vercel project. The Hobby plan keeps these for one hour.

YouTube offers 1440p and 4K only as AV1 or VP9, which some players (QuickTime on many Macs) cannot
open; VLC and Chrome can. Up to 1080p the file is normally H.264, which plays everywhere.

Sites change often — if a link stops working, update with `pip install -U yt-dlp`.
Only download content you own or have permission to save.

## License

MIT
