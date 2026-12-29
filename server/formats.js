// Picks what the hosted downloader streams from yt-dlp's list of formats.

const isHttp = (f) => /^https?$/.test(f.protocol ?? '');

/** "1080p" means the short side, so vertical videos are labelled correctly too. */
export const resolutionOf = (f) =>
    f.width && f.height ? Math.min(f.width, f.height) : f.height ?? 0;

/** Video and audio in one file. Sites that omit the codecs only list such files. */
const isCombined = (f) =>
    isHttp(f) && f.vcodec !== 'none' && f.acodec !== 'none' && Boolean(f.height || f.ext === 'mp4');
const isVideoOnly = (f) => isHttp(f) && f.vcodec && f.vcodec !== 'none' && f.acodec === 'none';
const isAudioOnly = (f) => isHttp(f) && f.acodec && f.acodec !== 'none' && f.vcodec === 'none';

/** Sorts by each score in turn, highest first. */
const best = (formats, ...scores) =>
    [...formats].sort((a, b) => {
        for (const score of scores) {
            const difference = score(b) - score(a);
            if (difference) return difference;
        }
        return 0;
    })[0];

// H.264 plays everywhere; AV1 and VP9 are what YouTube uses above 1080p.
const codecRank = (f) => {
    const index = ['vp0?9', 'av01', 'avc1|h264'].findIndex(c => new RegExp(`^(${c})`).test(f.vcodec ?? ''));
    return index + 1;
};

const bestVideo = (formats) => best(
    formats,
    resolutionOf,
    f => (!f.dynamic_range || f.dynamic_range === 'SDR' ? 1 : 0),
    codecRank,
    f => f.fps ?? 0,
    f => f.tbr ?? 0,
);

const bestAudio = (formats) => best(
    formats,
    // The original language before dubbed tracks, and plain stereo AAC before the rest.
    f => f.language_preference ?? -1,
    f => (/^mp4a/.test(f.acodec) ? 1 : 0),
    f => ((f.audio_channels ?? 2) <= 2 ? 1 : 0),
    f => (/-drc$/.test(f.format_id) ? 0 : 1),
    f => f.abr ?? f.tbr ?? 0,
);

const videoOptions = (formats, canMerge) => {
    const audio = canMerge ? bestAudio(formats.filter(isAudioOnly)) : undefined;
    return { audio, videos: formats.filter(f => isCombined(f) || (audio && isVideoOnly(f))) };
};

export const availableResolutions = (formats, canMerge) =>
    [...new Set(videoOptions(formats, canMerge).videos.map(resolutionOf).filter(Boolean))].sort((a, b) => b - a);

/**
 * The formats to send: one combined file, or a video and an audio stream to
 * join. Empty when the site has neither as plain http files.
 */
export const pickFormats = (formats, quality, canMerge) => {
    const { audio, videos } = videoOptions(formats, canMerge);
    const cap = quality === 'best' ? Infinity : Number(quality);
    const allowed = videos.filter(f => resolutionOf(f) <= cap);
    // Nothing that small: the smallest file is closest to what was asked for.
    const smallest = Math.min(...videos.map(resolutionOf));
    const pool = allowed.length ? allowed : videos.filter(f => resolutionOf(f) === smallest);

    const video = bestVideo(pool);
    if (!video) return [];
    // At the same resolution a ready-made file needs no joining.
    const combined = bestVideo(pool.filter(f => isCombined(f) && resolutionOf(f) === resolutionOf(video)));
    if (combined) return [combined];
    return [video, audio];
};
