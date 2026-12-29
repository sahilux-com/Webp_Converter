---
name: run-local
description: Set up and run this app on the user's own computer, including the Download tab (yt-dlp + ffmpeg). Use when the user wants to run or start the app locally, or when a YouTube link fails on the hosted site with "YouTube is blocking this website's server" or a sign-in / bot-check error.
---

# Run the app locally

The goal is a running app at a local address, with a Download tab that works. YouTube
often blocks the hosted site's servers; from a home connection it rarely does.

This only helps on the user's own computer. In a cloud or remote session, say so and stop:
they cannot open its `localhost`, and YouTube blocks cloud servers as well.

## 1. Check what is installed

Run these from the repository root and note what is missing or too old:

```bash
node --version      # needs 20.19+ or 22.12+
yt-dlp --version    # a date; update it if it is more than about a month old
ffmpeg -version     # any recent version
deno --version      # yt-dlp uses it to read all YouTube formats
```

Only the Download tab needs the last three.

## 2. Install what is missing

Show the user the command and get their OK before installing. Install only what is missing.

| System | Command |
|---|---|
| macOS (Homebrew) | `brew install node ffmpeg yt-dlp deno` |
| Windows (winget) | `winget install OpenJS.NodeJS.LTS`, `winget install Gyan.FFmpeg`, `winget install yt-dlp.yt-dlp`, `winget install DenoLand.Deno` |
| Debian / Ubuntu | `sudo apt install ffmpeg pipx`, then `pipx install "yt-dlp[default,deno]"`; Node from https://nodejs.org if apt's is too old |

- On Windows, open a new terminal afterwards so the new commands are found.
- With pipx, run `pipx ensurepath` and open a new terminal. `deno` is then installed for
  yt-dlp only, so `deno --version` still fails; that is fine.
- To update yt-dlp, use whatever installed it: `brew upgrade yt-dlp`,
  `winget upgrade yt-dlp.yt-dlp`, `pipx upgrade yt-dlp` or
  `pip install -U "yt-dlp[default,deno]"`.
- If yt-dlp is not on the `PATH`, set `YT_DLP_PATH` to its full path before starting the app.

## 3. Start the app

```bash
npm install
```

Then start it in the background, so that it keeps running, and read the address it prints:

```bash
npm run dev
```

It is normally http://localhost:5173. If that port is taken, Vite uses the next one.

## 4. Check that it works

Use the address from step 3:

```bash
curl -s http://localhost:5173/api/downloader/health
```

Expect `"ok":true` and `"mode":"local"`. `"ok":false` means the app cannot run yt-dlp: go back
to step 2, then restart the app. This does not check ffmpeg, so rely on step 1 for that.

Give the user the address and tell them to open the **Download** tab, paste a link, click
**Fetch video**, pick a quality and download. The app stops when `npm run dev` is stopped
(Ctrl+C in its terminal).

## If a download fails

The error ends with a `ref`. Find that line in `logs/downloader.log` and read `reason` and
`detail`, which holds yt-dlp's own words:

| `reason` | What to do |
|---|---|
| `bot_check`, `rate_limited` | Turn off any VPN, wait a while and try again. |
| `yt_dlp_missing` | Install yt-dlp or set `YT_DLP_PATH`, then restart the app. |
| `format_unavailable`, `forbidden`, `extraction_failed` | Update yt-dlp, check that Deno is installed, then restart the app. |
| `login_required`, `private`, `geo_blocked`, `unavailable` | The video is not publicly available here. The app does not support it. |
| `timeout`, `network` | Check the internet connection and try again. |

If `detail` mentions ffmpeg, install it and restart the app.

Do not suggest giving yt-dlp the user's YouTube cookies: YouTube can suspend the account.
