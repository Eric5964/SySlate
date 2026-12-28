import React, { useEffect, useRef, useState } from 'react';
import { Animated, AppState, Easing, StyleSheet, View } from 'react-native';
import { prefetchCover } from '../utils/coverPrefetch';

// Draws a cover without ever showing an empty frame while the next one loads.
// The layer already on screen stays underneath, and the new one is mounted on
// top of it and only shows once it has actually loaded, then fades in over the
// old one (cover to cover is a fade, not a cut). Changing the Image's source
// (or its key) used to leave one dark frame, which showed through as a black
// flash. A full-size to 720px swap of the SAME song is just another layer
// here, so it does not remount or blank either.
let layerSeq = 0;
const FADE_MS = 260;

// One cover image. The first layer of a view appears at once; one that lands on top of another fades in.
function ArtLayer({ layer, below, resizeMode, blurRadius, onLoaded, onFailed }) {
    // An "instant" layer (the view it is in is not showing, or is only just coming up) replaces what is under it without a fade.
    // Nothing fades while the app is not on screen: a fade started then only runs once the app is back, late.
    const fades = below && !layer.instant && AppState.currentState === 'active';
    const op = useRef(new Animated.Value(fades ? 0 : 1)).current;
    return (
        <Animated.Image
            source={{ uri: layer.uri }}
            style={[StyleSheet.absoluteFill, { opacity: op }]}
            resizeMode={resizeMode}
            blurRadius={blurRadius}
            onLoad={() => {
                if (!fades || AppState.currentState !== 'active') { op.setValue(1); onLoaded(layer, false); onLoaded(layer); return; }
                // Counts as the shown cover straight away (a skip during the fade stacks on top of it), and the layers
                // under it are dropped once it is fully in.
                onLoaded(layer, false);
                Animated.timing(op, { toValue: 1, duration: FADE_MS, easing: Easing.inOut(Easing.quad), useNativeDriver: true })
                    .start(() => onLoaded(layer, true));
            }}
            onError={() => onFailed(layer)}
        />
    );
}

export default function StableArt({ uri, style, resizeMode = 'cover', instant = false, blurRadius = 0, onShow }) {
    const instantRef = useRef(instant);
    instantRef.current = instant;
    const onShowRef = useRef(onShow);
    onShowRef.current = onShow;
    const [layers, setLayers] = useState(() => (uri ? [{ id: ++layerSeq, uri }] : []));
    const layersRef = useRef(layers);
    layersRef.current = layers;
    // The layer that has really finished loading (the one the person is looking at). A new uri is
    // stacked on top of THIS one, so skipping through several songs quickly (A, then B, then C
    // before B has loaded) keeps A drawn until C is ready, instead of dropping A for an unloaded B.
    const loadedIdRef = useRef(layers[0]?.id ?? null);

    useEffect(() => {
        if (!uri) {
            loadedIdRef.current = null;
            if (layersRef.current.length) setLayers([]);
            return undefined;
        }
        const cur = layersRef.current[layersRef.current.length - 1];
        if (cur?.uri === uri) return undefined;
        const layer = { id: ++layerSeq, uri, instant: instantRef.current };
        setLayers(prev => {
            const last = prev[prev.length - 1];
            if (last?.uri === uri) return prev;
            // Everything up to and including the cover that is showing stays (one that is still fading in keeps the
            // one under it until it is fully in); the new one goes on top.
            const at = prev.findIndex(l => l.id === loadedIdRef.current);
            const keep = at >= 0 ? prev.slice(0, at + 1) : prev.slice(0, 1);
            return [...keep, layer];
        });
        // The visible Image below is the real load; this only warms the cache
        // for the next screen. prefetchCover dedupes it against the playback
        // prefetches and logs failures only, instead of a start/end pair for
        // every mounted cover.
        prefetchCover(uri);
        return undefined;
    }, [uri]);

    const loaded = (layer, fadedIn = true) => {
        const cur = layersRef.current;
        const at = cur.findIndex(l => l.id === layer.id);
        if (at < 0) return;
        if (!fadedIn) {
            loadedIdRef.current = layer.id;
            // The top layer starts showing (or fading in) now: let a caller line up its own fade with it.
            if (cur[cur.length - 1]?.id === layer.id) onShowRef.current?.(layer.uri);
            return;
        }
        if (cur.length > 1 && at > 0) setLayers(prev => { const i = prev.findIndex(l => l.id === layer.id); return i > 0 ? prev.slice(i) : prev; });
        if (cur[cur.length - 1]?.id === layer.id) loadedIdRef.current = layer.id;
    };

    return (
        <View style={[styles.wrap, style]}>
            {layers.map((layer, i) => (
                <ArtLayer
                    key={layer.id}
                    layer={layer}
                    below={i > 0}
                    resizeMode={resizeMode}
                    blurRadius={blurRadius}
                    onLoaded={loaded}
                    onFailed={(l) => {
                        console.log('[COVER] load failed ' + l.uri);
                        // Keep the cover that is showing; just drop the one that failed.
                        setLayers(prev => (prev.length > 1 && prev[prev.length - 1].id === l.id ? prev.slice(0, -1) : prev));
                    }}
                />
            ))}
        </View>
    );
}

const styles = StyleSheet.create({
    wrap: { overflow: 'hidden' },
});
