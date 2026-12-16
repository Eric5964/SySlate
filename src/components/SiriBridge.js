import { useEffect, useMemo, useRef } from 'react';
import { AppState } from 'react-native';
import AudioEngine, { Event } from '../native/AudioEngine';
import { usePlayback } from '../context/PlaybackContext';
import { useLibrary } from '../context/LibraryContext';
import { usePreferences } from '../context/PreferencesContext';
import { ALL_SONGS_KEY, getSortedOrder } from '../utils/sortedOrder';
import { playCountKey } from '../utils/storage';

// The JavaScript half of the Siri / Shortcuts commands that name something in the library (the Swift half is
// SiriIntents.swift). It renders nothing and does two jobs:
//
//  1. While "Play by Name" is on, it keeps a compact index of song and playlist names in the app's own storage on the
//     native side, so Siri's words can be matched even when this code is not running. Turned off, the index is deleted.
//  2. It carries out the command an intent leaves waiting: an action and an id (never anything that was spoken), through
//     the same functions the buttons in the app use (play, shuffle, add to queue, shuffle on or off).
//
// Nothing here is sent anywhere off the phone.

const MAX_AGE_SEC = 90;

export default function SiriBridge() {
    const { siri } = usePreferences();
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
    latest.current = { songs, playlists, playback };

    // 1. The index.
    const lastSent = useRef(null);
    useEffect(() => {
        if (!(siri.enabled && siri.library)) {
            if (lastSent.current !== '') { lastSent.current = ''; AudioEngine.setSiriLibrary(''); }
            return undefined;
        }
        const t = setTimeout(() => {
            const json = JSON.stringify({
                songs: songs.map(s => ({ i: s.id, t: s.title || '', a: typeof s.artist === 'string' ? s.artist : '' })),
                playlists: [{ i: ALL_SONGS_KEY, n: 'All Songs' }, ...(playlists || []).map(p => ({ i: p.path, n: p.name }))],
            });
            if (json !== lastSent.current) { lastSent.current = json; AudioEngine.setSiriLibrary(json); }
        }, 2000);
        return () => clearTimeout(t);
    }, [siri.enabled, siri.library, songs, playlists]);

    // 2. The commands.
    const busy = useRef(false);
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

        const take = async () => {
            if (busy.current) return;
            busy.current = true;
            try {
                for (let n = 0; n < 5; n++) {
                    const raw = await AudioEngine.takeSiriPending();
                    if (!raw) break;
                    const { at, cmd } = JSON.parse(raw);
                    if (!cmd || Date.now() / 1000 - at > MAX_AGE_SEC) continue;
                    if (cmd.action !== 'shuffleOn' && cmd.action !== 'shuffleOff' && !(await libraryReady())) continue;
                    await run(cmd);
                }
            } catch (e) {
                console.log('[SIRI] command failed: ' + (e?.message || e));
            } finally {
                busy.current = false;
            }
        };

        take();
        const sub = AudioEngine.addEventListener(Event.SiriCommand, take);
        const appSub = AppState.addEventListener('change', (st) => { if (st === 'active') take(); });
        return () => { sub.remove(); appSub.remove(); };
    }, []);

    return null;
}
