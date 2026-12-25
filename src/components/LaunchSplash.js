import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Image, Animated, Easing, StyleSheet, useWindowDimensions } from 'react-native';
import AudioEngine from '../native/AudioEngine';
import { getAppIconColors } from '../utils/appIcons';
import { mixHex } from '../utils/color';
import { TURN_MS, easeTurn } from '../utils/splashMotion';
import STARS from '../utils/starsImage';

const LAUNCH_BG = '#0a0a0a';
const FADE_OUT_MS = 220;
const BANDS = 32;

// Full-screen launch cover: plain native-launch black first, then the chosen
// icon's top-to-bottom colors and stars fade in, and the stars turn while the app
// loads (see splashMotion). When visible turns false the cover fades out and
// unmounts, with the stars still turning.
export default function LaunchSplash({ visible }) {
    const { width } = useWindowDimensions();
    const [mounted, setMounted] = useState(true);
    const [iconName, setIconName] = useState(null);
    const colorsOpacity = useRef(new Animated.Value(0)).current;
    const starsOpacity = useRef(new Animated.Value(0)).current;
    const fade = useRef(new Animated.Value(1)).current;
    const spin = useRef(new Animated.Value(0)).current;   // in turns
    const revealed = useRef(false);

    useEffect(() => {
        let alive = true;
        AudioEngine.getAppIcon()
            .then(name => { if (alive) setIconName(name || ''); })
            .catch(() => { if (alive) setIconName(''); });
        return () => { alive = false; };
    }, []);

    const colors = useMemo(() => getAppIconColors(iconName || ''), [iconName]);
    const bands = useMemo(
        () => Array.from({ length: BANDS }, (_, i) => mixHex(colors.top, colors.bottom, i / (BANDS - 1))),
        [colors]
    );

    useEffect(() => {
        if (iconName === null || revealed.current) return undefined;
        revealed.current = true;
        const anim = Animated.parallel([
            Animated.timing(colorsOpacity, { toValue: 1, duration: 220, easing: Easing.out(Easing.quad), useNativeDriver: true }),
            Animated.timing(starsOpacity, { toValue: 1, duration: 240, delay: 40, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        ]);
        anim.start();
        return () => anim.stop();
    }, [iconName, colorsOpacity, starsOpacity]);

    // The turning is tied to the cover being there at all, not to loading: it carries on through the fade.
    useEffect(() => {
        if (!mounted) return undefined;
        spin.setValue(0);
        const loop = Animated.loop(Animated.timing(spin, { toValue: 1, duration: TURN_MS, easing: easeTurn, useNativeDriver: true }));
        loop.start();
        return () => loop.stop();
    }, [mounted, spin]);

    useEffect(() => {
        fade.stopAnimation();
        if (visible) {
            setMounted(true);
            fade.setValue(1);
            return undefined;
        }
        const anim = Animated.timing(fade, { toValue: 0, duration: FADE_OUT_MS, easing: Easing.out(Easing.quad), useNativeDriver: true });
        anim.start(({ finished }) => { if (finished) setMounted(false); });
        return () => anim.stop();
    }, [visible, fade]);

    const rotate = useMemo(() => spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }), [spin]);

    if (!mounted) return null;

    const starsSize = Math.round(width * 0.45);
    return (
        <Animated.View
            pointerEvents={visible ? 'auto' : 'none'}
            onStartShouldSetResponder={() => true}
            style={[s.root, { opacity: fade }]}
        >
            <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: colorsOpacity }]}>
                {bands.map((color, i) => (
                    <View key={i} style={{ flex: 1, backgroundColor: color }} />
                ))}
            </Animated.View>
            <View pointerEvents="none" style={s.center}>
                <Animated.View style={{ opacity: starsOpacity, transform: [{ rotate }] }}>
                    <Image source={{ uri: STARS }} style={{ width: starsSize, height: starsSize }} resizeMode="contain" />
                </Animated.View>
            </View>
        </Animated.View>
    );
}

const s = StyleSheet.create({
    root: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: LAUNCH_BG },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
