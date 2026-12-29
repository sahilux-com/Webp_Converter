import React, { useEffect, useRef, useState } from 'react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { AlertTriangle, Download, Film, Loader2, Music, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import { formatSize, triggerDownload } from '@/utils/format';

const API = '/api/downloader';

const QUALITIES = [
    { id: 'best', label: 'Best' },
    { id: '2160', label: '4K', height: 2160 },
    { id: '1440', label: '1440p', height: 1440 },
    { id: '1080', label: '1080p', height: 1080 },
    { id: '720', label: '720p', height: 720 },
    { id: '480', label: '480p', height: 480 },
    { id: '360', label: '360p', height: 360 },
    { id: 'audio', label: 'MP3 audio' },
];

/** The ref finds the matching line in the server log. */
const withRef = (message, ref) => (ref ? `${message} (ref: ${ref})` : message);

const request = async (path, options) => {
    let response;
    try {
        response = await fetch(`${API}${path}`, options);
    } catch {
        throw new Error('The download service is not reachable. Check your connection and try again.');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(withRef(data.error || `Request failed (${response.status})`, data.ref));
    return data;
};

const postJson = (path, body) =>
    request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });

const formatDuration = (seconds) => {
    if (!seconds) return null;
    const total = Math.round(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

const VideoDownloader = () => {
    const [url, setUrl] = useState('');
    const [info, setInfo] = useState(null);
    const [loadingInfo, setLoadingInfo] = useState(false);
    const [quality, setQuality] = useState('best');
    const [job, setJob] = useState(null);
    const [error, setError] = useState(null);
    const [serviceOk, setServiceOk] = useState(true);
    // 'local' downloads through jobs with progress; 'hosted' streams the file directly.
    const [mode, setMode] = useState('local');
    const pollRef = useRef(null);

    useEffect(() => {
        request('/health')
            .then(data => {
                setServiceOk(data.ok);
                if (data.mode) setMode(data.mode);
            })
            .catch(() => setServiceOk(false));
        return () => clearTimeout(pollRef.current);
    }, []);

    const busy = job?.status === 'downloading' || job?.status === 'processing';

    const handleFetch = async (event) => {
        event.preventDefault();
        if (!url.trim() || loadingInfo || busy) return;
        setLoadingInfo(true);
        setError(null);
        setInfo(null);
        setJob(null);
        try {
            setInfo(await postJson('/info', { url }));
            setQuality('best');
        } catch (err) {
            setError(err.message);
        } finally {
            setLoadingInfo(false);
        }
    };

    const saveFile = (finished) => triggerDownload(`${API}/jobs/${finished.id}/file`, finished.filename);

    const poll = (id) => {
        pollRef.current = setTimeout(async () => {
            try {
                const next = await request(`/jobs/${id}`);
                setJob(next);
                if (next.status === 'done') {
                    saveFile(next);
                    toast.success('Download ready');
                } else if (next.status === 'error') {
                    setError(withRef(next.error, next.ref));
                } else {
                    poll(id);
                }
            } catch (err) {
                setJob(null);
                setError(err.message);
            }
        }, 700);
    };

    const handleDownload = async () => {
        setError(null);
        if (mode === 'hosted') {
            const params = new URLSearchParams({ url: info.url, quality, name: info.title });
            triggerDownload(`${API}/file?${params}`, `${info.title}.mp4`);
            toast.success('Download started — check your browser downloads');
            return;
        }
        try {
            const started = await postJson('/jobs', { url: info.url, quality });
            setJob(started);
            poll(started.id);
        } catch (err) {
            setError(err.message);
        }
    };

    const handleCancel = () => {
        clearTimeout(pollRef.current);
        if (job) request(`/jobs/${job.id}`, { method: 'DELETE' }).catch(() => {});
        setJob(null);
    };

    const qualityOptions = QUALITIES.filter(q =>
        (q.id !== 'audio' || mode === 'local')
        && (!q.height || !info?.maxHeight || q.height <= info.maxHeight)
    );

    return (
        <div className="space-y-6">
            {!serviceOk && (
                <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
                    <AlertTriangle size={18} className="mt-0.5 shrink-0" />
                    <p>
                        The download service is not available right now. If you are running the app
                        yourself, install <code className="font-mono">yt-dlp</code> and{' '}
                        <code className="font-mono">ffmpeg</code>{' '}
                        (<code className="font-mono">pip install -U yt-dlp</code>), then restart{' '}
                        <code className="font-mono">npm run dev</code>.
                    </p>
                </div>
            )}

            <Card className="bg-white border-slate-200 shadow-sm">
                <CardHeader>
                    <CardTitle className="text-slate-900">Video link</CardTitle>
                    <CardDescription className="text-slate-500">
                        Paste a YouTube, X / Twitter, Pinterest or Instagram link.
                    </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                    <form onSubmit={handleFetch} className="flex flex-col gap-3 sm:flex-row">
                        <Input
                            type="url"
                            value={url}
                            onChange={(e) => setUrl(e.target.value)}
                            placeholder="https://www.youtube.com/watch?v=..."
                            aria-label="Video link"
                            className="flex-1"
                        />
                        <Button
                            type="submit"
                            className="bg-indigo-600 text-white hover:bg-indigo-700"
                            disabled={!url.trim() || loadingInfo || busy}
                        >
                            {loadingInfo
                                ? <Loader2 size={16} className="mr-2 animate-spin" />
                                : <Search size={16} className="mr-2" />}
                            {loadingInfo ? 'Fetching' : 'Fetch video'}
                        </Button>
                    </form>
                    {error && <p className="text-sm text-red-600">{error}</p>}
                    <p className="text-xs text-slate-400">
                        Only download videos you own or have permission to save.
                    </p>
                </CardContent>
            </Card>

            {info && (
                <Card className="bg-white border-slate-200 shadow-sm">
                    <CardContent className="flex flex-col gap-6 p-6 md:flex-row">
                        <div className="flex aspect-video w-full shrink-0 items-center justify-center overflow-hidden rounded-xl bg-slate-100 md:w-72">
                            {info.thumbnail ? (
                                <img
                                    src={info.thumbnail}
                                    alt=""
                                    referrerPolicy="no-referrer"
                                    className="h-full w-full object-cover"
                                />
                            ) : (
                                <Film size={36} className="text-slate-400" />
                            )}
                        </div>

                        <div className="flex min-w-0 flex-1 flex-col gap-4">
                            <div className="space-y-2">
                                <div className="flex flex-wrap items-center gap-2">
                                    <Badge variant="secondary" className="bg-slate-100 text-slate-600">
                                        {info.platformLabel}
                                    </Badge>
                                    {formatDuration(info.duration) && (
                                        <span className="text-xs text-slate-500">{formatDuration(info.duration)}</span>
                                    )}
                                    {info.maxHeight && (
                                        <span className="text-xs text-slate-500">up to {info.maxHeight}p</span>
                                    )}
                                </div>
                                <h3 className="break-words text-lg font-semibold text-slate-900">{info.title}</h3>
                                {info.uploader && <p className="text-sm text-slate-500">{info.uploader}</p>}
                            </div>

                            <div className="flex flex-wrap gap-1 self-start rounded-lg bg-slate-100 p-1">
                                {qualityOptions.map(option => (
                                    <button
                                        key={option.id}
                                        type="button"
                                        disabled={busy}
                                        onClick={() => setQuality(option.id)}
                                        className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-60 ${quality === option.id
                                            ? 'bg-white text-slate-900 shadow-sm'
                                            : 'text-slate-500 hover:text-slate-900'
                                            }`}
                                    >
                                        {option.id === 'audio' && <Music size={12} />}
                                        {option.label}
                                    </button>
                                ))}
                            </div>

                            {busy ? (
                                <div className="space-y-2">
                                    <div className="flex items-center justify-between text-sm text-slate-600">
                                        <span>
                                            {job.status === 'processing' ? 'Finishing up…' : `Downloading… ${job.progress}%`}
                                        </span>
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            className="text-slate-500 hover:text-red-600 hover:bg-red-50"
                                            onClick={handleCancel}
                                        >
                                            <X size={15} className="mr-1" /> Cancel
                                        </Button>
                                    </div>
                                    <Progress value={job.status === 'processing' ? 100 : job.progress} />
                                </div>
                            ) : (
                                <div className="flex flex-wrap items-center gap-3">
                                    <Button
                                        className="bg-indigo-600 text-white hover:bg-indigo-700"
                                        onClick={handleDownload}
                                    >
                                        <Download size={16} className="mr-2" />
                                        Download {quality === 'audio' ? 'MP3' : 'MP4'}
                                    </Button>
                                    {job?.status === 'done' && (
                                        <button
                                            type="button"
                                            onClick={() => saveFile(job)}
                                            className="text-sm text-slate-500 underline-offset-2 hover:text-slate-900 hover:underline"
                                        >
                                            Save {job.filename} again ({formatSize(job.size)})
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>
                    </CardContent>
                </Card>
            )}
        </div>
    );
};

export default VideoDownloader;
