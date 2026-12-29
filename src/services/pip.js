// Picture in Picture. The window is drawn natively (ios/SySlate/PipController.swift), which reads the song and the
// position from the engine itself. This module opens and closes it and keeps it supplied with what only JS knows:
// the lyrics, the cover file, the names as the app writes them and the theme colors. It runs apart from any screen,
// so the window stays up to date with the Player closed and the app in the background.
import { Alert } from 'react-native';
import AudioEngine, { Event } from '../native/AudioEngine';
import { getLyrics } from '../utils/lyrics';
import { getCachedArtFast, getCachedArt, playerArtUri } from '../utils/embeddedArt';
import { formatArtists, ARTIST_DISPLAY_MAX } from '../utils/artists';
import { withGapRows, pipLines, pipWindow } from '../utils/pipData';

const REFRESH_MS = 2000;       // picks up queue changes and covers read late
// The native side gives up after 3 s and logs why. This is only the backup, so it has to be later:
// firing first would cancel the native timer before the reason is logged.
const OPEN_TIMEOUT_MS = 4000;

let options = {
    mode: 'lyrics', bg: '#000000', surface: '#0f0f0f', lit: '#ffffff', dim: '#8c8c8c', coverUnderEffect: 'dim',
    showCover: true, coverShape: 'rounded', cover: 372, topPad: 50, lyricsFs: 24, lyricsLh: 34, lyricsMargin: 7, lyricsPadH: 6,
    lyricsOn: true, gapSec: 0, offsetSec: 0, separator: undefined, join: undefined,
};
let active = false;    // the window is open
let wanted = false;    // asked for, not yet reported open
let timer = null;
let openTimer = null;
let subscriptions = null;
let lastSent = '';
let feeding = false;
let feedAgain = false;
const listeners = new Set();

export const isPipActive = () => active;
export const pipSupported = () => AudioEngine.pipSupported();

export function subscribePip(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function setActive(next) {
    if (active === next) return;
    active = next;
    listeners.forEach(fn => fn(active));
}

function stopFeeding() {
    wanted = false;
    if (timer) { clearInterval(timer); timer = null; }
    if (openTimer) { clearTimeout(openTimer); openTimer = null; }
    lastSent = '';
}

const nativeOptions = () => ({
    mode: options.mode, bg: options.bg, surface: options.surface, lit: options.lit, dim: options.dim,
    coverUnderEffect: options.coverUnderEffect, showCover: options.showCover, coverShape: options.coverShape,
    cover: options.cover, topPad: options.topPad, lyricsFs: options.lyricsFs, lyricsLh: options.lyricsLh,
    lyricsMargin: options.lyricsMargin, lyricsPadH: options.lyricsPadH,
});

async function songData(track) {
    let lines = [];
    if (options.lyricsOn && options.mode !== 'cover') {
        try { lines = pipLines(withGapRows(await getLyrics(track), options.gapSec), options.gapSec); } catch { }
    }
    let cover = null;
    try { cover = playerArtUri(track.artwork || await getCachedArtFast(track) || await getCachedArt(track)) || null; } catch { }
    return {
        id: track.id,
        title: track.ourTitle ?? track.title ?? '',
        artist: formatArtists(track.artist, options.separator, options.join, ARTIST_DISPLAY_MAX) || '',
        cover,
        offset: options.offsetSec,
        lines,
    };
}

async function feed() {
    if (!wanted && !active) return;
    if (feeding) { feedAgain = true; return; }
    feeding = true;
    try {
        const [queue, index] = await Promise.all([AudioEngine.getQueue(), AudioEngine.getCurrentTrack()]);
        const songs = [];
        for (const track of pipWindow(queue, index)) songs.push(await songData(track));
        if (songs.length && (wanted || active)) {
            const signature = JSON.stringify(songs.map(s => [s.id, s.title, s.artist, s.cover, s.offset, s.lines.length, s.lines[0]?.t]));
            if (signature !== lastSent) {
                lastSent = signature;
                await AudioEngine.pipSetSongs(songs);
            }
        }
    } catch (e) {
        console.log(`[PIP] could not send the songs: ${e?.message}`);
    } finally {
        feeding = false;
        if (feedAgain) { feedAgain = false; feed(); }
    }
}

function listen() {
    if (subscriptions) return;
    subscriptions = [
        AudioEngine.addEventListener(Event.PipState, (e) => {
            if (e?.active) {
                wanted = false;
                if (openTimer) { clearTimeout(openTimer); openTimer = null; }
                setActive(true);
                return;
            }
            stopFeeding();
            setActive(false);
            if (e?.error) Alert.alert('Picture in Picture', e.error);
        }),
        AudioEngine.addEventListener(Event.PlaybackTrackChanged, () => { feed(); }),
    ];
}

export async function startPip() {
    if (active || wanted || !AudioEngine.pipSupported()) return;
    listen();
    wanted = true;
    lastSent = '';
    try {
        await AudioEngine.pipSetOptions(nativeOptions());
        await feed();
        if (!wanted) return;
        if (!timer) timer = setInterval(feed, REFRESH_MS);
        openTimer = setTimeout(() => {
            openTimer = null;
            if (active || !wanted) return;
            console.log('[PIP] did not open within 3 s');
            stopFeeding();
            AudioEngine.pipStop();
            Alert.alert('Picture in Picture', "Couldn't open Picture in Picture within 3 seconds.");
        }, OPEN_TIMEOUT_MS);
        const ok = await AudioEngine.pipStart();
        if (!ok) stopFeeding();
    } catch (e) {
        stopFeeding();
        console.log(`[PIP] could not start: ${e?.message}`);
    }
}

export function stopPip() {
    if (!active && !wanted) return;
    stopFeeding();
    AudioEngine.pipStop();
}

export const togglePip = () => ((active || wanted) ? stopPip() : startPip());

// Settings, lyric options and theme colors. Sent on at once while the window is open.
export function setPipOptions(next) {
    options = { ...options, ...next };
    if (!active && !wanted) return;
    AudioEngine.pipSetOptions(nativeOptions());
    lastSent = '';
    feed();
}
