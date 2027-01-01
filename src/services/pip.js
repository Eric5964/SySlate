// Picture in Picture. The window is drawn natively (ios/SySlate/PipController.swift), which reads the song and the
// position from the engine itself. This module handles the Player's toggle and keeps PiP supplied with what only JS
// knows: the lyrics, the cover file, the names as the app writes them and the theme colors. It runs apart from any
// screen, so the window stays up to date with the Player closed and the app in the background.
// Turning the toggle on arms the native controller: nothing opens yet, and when the app goes to the background iOS
// opens the window. Coming back closes the window but leaves the toggle on, so leaving again opens it again. Turning
// the toggle off closes the window and disarms it.
import { Alert } from 'react-native';
import AudioEngine, { Event } from '../native/AudioEngine';
import { getLyrics } from '../utils/lyrics';
import { getCachedArtFast, getCachedArt, playerArtUri } from '../utils/embeddedArt';
import { formatArtists, ARTIST_DISPLAY_MAX } from '../utils/artists';
import { withGapRows, pipLines, pipWindow } from '../utils/pipData';

const REFRESH_MS = 2000;       // picks up queue changes and covers read late

let options = {
    mode: 'lyrics', bg: '#000000', surface: '#0f0f0f', lit: '#ffffff', dim: '#8c8c8c', coverUnderEffect: 'dim',
    showCover: true, coverShape: 'rounded', cover: 372, topPad: 50, lyricsFs: 24, lyricsLh: 34, lyricsMargin: 7, lyricsPadH: 6,
    lyricsOn: true, viz: false, gapSec: 0, offsetSec: 0, separator: undefined, join: undefined,
};
let armed = false;     // toggle on: native controller armed, ready to open on leaving the app
let active = false;    // the PiP window is open right now
let want = false;      // the user's latest toggle choice while a native request is in flight
let starting = false;  // an arm request is in flight
let startGen = 0;
let timer = null;
let subscriptions = null;
let lastSent = '';
let feeding = false;
let feedAgain = false;
const listeners = new Set();

export const isPipArmed = () => armed;
export const isPipActive = () => active;
export const pipSupported = () => AudioEngine.pipSupported();

export function subscribePip(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function setArmed(next) {
    if (armed === next) return;
    armed = next;
    listeners.forEach(fn => fn(armed));
}

function setActive(next) {
    active = next;
}

function stopFeeding() {
    if (timer) { clearInterval(timer); timer = null; }
    lastSent = '';
}

function startFeedTimer() {
    if (!timer && armed) timer = setInterval(feed, REFRESH_MS);
}

const nativeOptions = () => ({
    mode: options.mode, bg: options.bg, surface: options.surface, lit: options.lit, dim: options.dim,
    coverUnderEffect: options.coverUnderEffect, showCover: options.showCover, coverShape: options.coverShape,
    cover: options.cover, topPad: options.topPad, lyricsFs: options.lyricsFs, lyricsLh: options.lyricsLh,
    lyricsMargin: options.lyricsMargin, lyricsPadH: options.lyricsPadH, viz: options.viz,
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
    if (!armed && !active) return;
    if (feeding) { feedAgain = true; return; }
    feeding = true;
    try {
        const [queue, index] = await Promise.all([AudioEngine.getQueue(), AudioEngine.getCurrentTrack()]);
        const songs = [];
        for (const track of pipWindow(queue, index)) songs.push(await songData(track));
        if (songs.length && (armed || active)) {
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
            if (e?.armed) {
                if (!want) {
                    // A stale arm event after the user already turned the toggle off: make sure native is off too.
                    setArmed(false);
                    setActive(false);
                    stopFeeding();
                    AudioEngine.pipStop();
                    return;
                }
                setArmed(true);
                setActive(!!e.active);
                AudioEngine.pipSetOptions(nativeOptions());
                feed();
                startFeedTimer();
                return;
            }
            // An old disarm event can arrive while a fresh arm request is still in flight; wait for its answer.
            if (starting && !e?.error) return;
            want = false;
            setArmed(false);
            setActive(false);
            stopFeeding();
            if (e?.error) Alert.alert('Picture in Picture', e.error);
        }),
        AudioEngine.addEventListener(Event.PlaybackTrackChanged, () => { if (armed || active) feed(); }),
    ];
}

// Arms PiP: the toggle turns on now, and the window opens when the app goes to the background.
export async function startPip() {
    if (armed || starting || want || active || !AudioEngine.pipSupported()) return;
    listen();
    want = true;
    starting = true;
    const gen = ++startGen;
    try {
        await AudioEngine.pipSetOptions(nativeOptions());
        if (gen !== startGen || !want) return;
        const ok = await AudioEngine.pipStart();
        if (gen !== startGen || !want) {
            // Undo an arm that finished after the user turned it off, unless a newer arm wants it.
            if (ok && !want) AudioEngine.pipStop();
            return;
        }
        if (!ok) {
            want = false;
            setArmed(false);
            stopFeeding();
            return;
        }
        setArmed(true);
        lastSent = '';
        feed();
        startFeedTimer();
    } catch (e) {
        want = false;
        setArmed(false);
        stopFeeding();
        console.log(`[PIP] could not arm: ${e?.message}`);
    } finally {
        if (gen === startGen) starting = false;
    }
}

export function stopPip() {
    want = false;
    starting = false;
    startGen += 1;
    setArmed(false);
    setActive(false);
    stopFeeding();
    // Always tell native too, so it cannot stay armed if JS lost track of the toggle.
    AudioEngine.pipStop();
}

export const togglePip = () => ((armed || want || active) ? stopPip() : startPip());

// Settings, lyric options and theme colors. Sent on at once while armed or open.
export function setPipOptions(next) {
    options = { ...options, ...next };
    if (!armed && !active) return;
    AudioEngine.pipSetOptions(nativeOptions());
    lastSent = '';
    feed();
}
