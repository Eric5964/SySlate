import { useEffect, useMemo, useRef } from 'react';
import { AppState } from 'react-native';
import AudioEngine, { Event } from '../native/AudioEngine';
import { usePlayback } from '../context/PlaybackContext';
import { useLibrary } from '../context/LibraryContext';
import { usePreferences } from '../context/PreferencesContext';
import { SIRI_DEFAULTS } from '../utils/storage';
import { ALL_SONGS_KEY, getSortedOrder } from '../utils/sortedOrder';
import { playCountKey } from '../utils/storage';
import { splitArtists } from '../utils/artists';

// The JavaScript half of the Siri / Shortcuts commands that name something in the library (the Swift half is
// SiriIntents.swift). It renders nothing and does two jobs:
//
//  1. While Siri is on, it keeps a compact index of song and playlist names in the app's own storage on the
//     native side, so Siri's words can be matched even when this code is not running. Turned off, the index is deleted.
//  2. It carries out the command an intent leaves waiting: an action and an id (never anything that was spoken), through
//     the same functions the buttons in the app use (play, shuffle, add to queue, shuffle on or off).
//
// Nothing here is sent anywhere off the phone.

const MAX_AGE_SEC = 90;

export default function SiriBridge({ ready }) {
    const { siri, artistSeparator } = usePreferences();
    const { playlists, allSongs } = useLibrary();
    const playback = usePlayback();

    // One entry per song, the way All Songs lists them.
    const songs = useMemo(() => {
        const seen = new Set();
        const out = [];
        for (const s of allSongs || []) {
            const key = playCountKey(s);
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(s);
        }
        return out;
    }, [allSongs]);

    const latest = useRef({});
    latest.current = { songs, playlists, playback, artistSeparator, ready };

    // 1. The index.
    const lastSent = useRef(null);
    useEffect(() => {
        // Before the saved settings have loaded, "off" is only the default: deleting here wiped the index at every launch.
        if (siri === SIRI_DEFAULTS) return undefined;
        if (!siri.enabled) {
            if (lastSent.current !== '') { lastSent.current = ''; AudioEngine.setSiriLibrary(''); }
            return undefined;
        }
        if (!songs.length) return undefined;   // still loading: never replace the index with an empty one
        const t = setTimeout(() => {
            const artists = new Map();
            for (const s of songs) {
                if (typeof s.artist !== 'string') continue;
                for (const name of splitArtists(s.artist, artistSeparator)) artists.set(name.toLowerCase(), name);
            }
            const json = JSON.stringify({
                artists: [...artists.values()],
                songs: songs.map(s => ({ i: s.id, t: s.title || '', a: typeof s.artist === 'string' ? s.artist : '' })),
                playlists: [{ i: ALL_SONGS_KEY, n: 'All Songs' }, ...(playlists || []).map(p => ({ i: p.path, n: p.name }))],
            });
            if (json !== lastSent.current) { lastSent.current = json; AudioEngine.setSiriLibrary(json); }
        }, 2000);
        return () => clearTimeout(t);
    }, [siri, songs, playlists, artistSeparator]);

    // 2. The commands.
    const busy = useRef(false);
    const retry = useRef(false);
    const kick = useRef(() => { });
    const firstKick = useRef(true);
    const startedAt = useRef(Date.now());
    useEffect(() => {
        const sortedAll = async () => getSortedOrder(ALL_SONGS_KEY, latest.current.songs);
        const resolvePlaylist = async (id) => {
            if (id === ALL_SONGS_KEY) {
                const sorted = await sortedAll();
                return { name: 'All Songs', path: ALL_SONGS_KEY, songs: sorted };
            }
            return (latest.current.playlists || []).find(p => p.path === id) || null;
        };

        const run = async (cmd) => {
            const { playback: pb, songs: all } = latest.current;
            switch (cmd.action) {
                case 'play':
                case 'pause':
                case 'next':
                case 'previous':
                    await AudioEngine.runSiriPlayback(cmd.action);
                    return;
                case 'playSong': {
                    const song = all.find(s => s.id === cmd.id);
                    if (!song) return;
                    const sorted = await sortedAll();
                    await pb.playSongFromPlaylist({ name: 'All Songs', path: ALL_SONGS_KEY, songs: sorted }, song.id);
                    return;
                }
                case 'queueSong': {
                    const song = all.find(s => s.id === cmd.id);
                    if (song) await pb.addToQueue(song, 'All Songs');
                    return;
                }
                case 'playArtist': {
                    const want = String(cmd.id).toLowerCase();
                    const sep = latest.current.artistSeparator;
                    const list = (await sortedAll()).filter(s => typeof s.artist === 'string'
                        && splitArtists(s.artist, sep).some(a => a.toLowerCase() === want));
                    // Filed under All Songs' path so nothing has to know about a new kind of playlist.
                    if (list.length) await pb.playPlaylistOrdered({ name: cmd.id, path: ALL_SONGS_KEY, songs: list }, list);
                    return;
                }
                case 'queuePlaylist': {
                    // The same as swiping the playlist's Play button: it takes over after this song, in its own
                    // order, and with nothing playing it just starts.
                    const pl = await resolvePlaylist(cmd.id);
                    if (!pl) return;
                    const order = pl.path === ALL_SONGS_KEY ? pl.songs : undefined;
                    const r = await pb.queuePlaylistNext(pl, false, order);
                    if (!r.ok && r.reason === 'nothing-playing') await pb.playPlaylistOrdered(pl, order);
                    return;
                }
                case 'playPlaylist': {
                    const pl = await resolvePlaylist(cmd.id);
                    if (pl) await pb.playPlaylistOrdered(pl, pl.path === ALL_SONGS_KEY ? pl.songs : null);
                    return;
                }
                case 'shufflePlaylist': {
                    const pl = await resolvePlaylist(cmd.id);
                    if (pl) await pb.playPlaylistShuffled(pl);
                    return;
                }
                case 'shuffleOn':
                case 'shuffleOff': {
                    const want = cmd.action === 'shuffleOn';
                    if (!!latest.current.playback.shuffleOn !== want) await latest.current.playback.toggleShuffle();
                    return;
                }
                default:
            }
        };

        // A command that arrives before the library has loaded (the app was not running) waits for it.
        const libraryReady = async () => {
            for (let i = 0; i < 60; i++) {
                if (latest.current.songs.length > 0) {
                    const uptime = Date.now() - startedAt.current;
                    if (uptime < 6000) await new Promise(r => setTimeout(r, 6000 - uptime));
                    return true;
                }
                await new Promise(r => setTimeout(r, 250));
            }
            return false;
        };

        // The engine must be set up and the last session restored first, or "play" and "shuffle" are run on an empty
        // player and lost. Capped so a failed restore cannot hold commands for ever.
        const appReady = async () => {
            if (latest.current.ready) return;
            while (!latest.current.ready && Date.now() - startedAt.current < 8000) await new Promise(r => setTimeout(r, 200));
            await new Promise(r => setTimeout(r, 300));
        };

        const take = async () => {
            if (busy.current) { retry.current = true; return; }
            busy.current = true;
            try {
                for (let n = 0; n < 50; n++) {
                    const raw = await AudioEngine.takeSiriPending();
                    if (!raw) break;
                    let entry = null;
                    try { entry = JSON.parse(raw); } catch { break; }
                    const { id, at, cmd } = entry || {};
                    if (!id || !cmd) break;
                    if (Date.now() / 1000 - at > MAX_AGE_SEC) { await AudioEngine.ackSiriPending(id); continue; }
                    await appReady();
                    const transport = cmd.action === 'play' || cmd.action === 'pause' || cmd.action === 'next' || cmd.action === 'previous';
                    // A library command that is not ready (or still loading) stays queued; the library effect below and the
                    // next poke will pick it up. Nothing is dropped just because the library is slow or empty.
                    if (!transport && cmd.action !== 'shuffleOn' && cmd.action !== 'shuffleOff' && !(await libraryReady())) break;
                    try {
                        await run(cmd);
                    } finally {
                        await AudioEngine.ackSiriPending(id);
                    }
                }
            } catch (e) {
                console.log('[SIRI] command failed: ' + (e?.message || e));
            } finally {
                busy.current = false;
                if (retry.current) {
                    retry.current = false;
                    setTimeout(take, 0);
                }
            }
        };

        kick.current = take;
        take();
        const sub = AudioEngine.addEventListener(Event.SiriCommand, take);
        const appSub = AppState.addEventListener('change', (st) => { if (st === 'active') take(); });
        return () => { kick.current = () => { }; sub.remove(); appSub.remove(); };
    }, []);
    // A command left waiting for the library runs as soon as it arrives.
    useEffect(() => {
        if (firstKick.current) { firstKick.current = false; return; }
        kick.current();
    }, [songs, playlists]);

    return null;
}
