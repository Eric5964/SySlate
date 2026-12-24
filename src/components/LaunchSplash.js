import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Image, Animated, Easing, StyleSheet, useWindowDimensions } from 'react-native';
import AudioEngine from '../native/AudioEngine';
import { getAppIconColors } from '../utils/appIcons';
import { mixHex } from '../utils/color';
import STARS from '../utils/starsImage';

const LAUNCH_BG = '#0a0a0a';
const FADE_OUT_MS = 350;
const BANDS = 32;

// Full-screen launch cover: plain native-launch black first, then the chosen
// icon's top-to-bottom colors and stars fade in. When visible turns false it
// fades out and unmounts.
export default function LaunchSplash({ visible }) {
    const { width } = useWindowDimensions();
    const [mounted, setMounted] = useState(true);
    const [iconName, setIconName] = useState(null);
    const colorsOpacity = useRef(new Animated.Value(0)).current;
    const starsOpacity = useRef(new Animated.Value(0)).current;
    const fade = useRef(new Animated.Value(1)).current;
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
            Animated.timing(colorsOpacity, { toValue: 1, duration: 380, easing: Easing.out(Easing.quad), useNativeDriver: true }),
            Animated.timing(starsOpacity, { toValue: 1, duration: 440, delay: 100, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        ]);
        anim.start();
        return () => anim.stop();
    }, [iconName, colorsOpacity, starsOpacity]);

    useEffect(() => {
        fade.stopAnimation();
        if (visible) {
            setMounted(true);
            Animated.timing(fade, { toValue: 1, duration: 150, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
            return undefined;
        }
        const anim = Animated.timing(fade, { toValue: 0, duration: FADE_OUT_MS, easing: Easing.out(Easing.quad), useNativeDriver: true });
        anim.start(({ finished }) => { if (finished) setMounted(false); });
        return () => anim.stop();
    }, [visible, fade]);

    if (!mounted) return null;

    const starsSize = Math.round(width * 0.45);
    return (
        <Animated.View
            pointerEvents="auto"
            onStartShouldSetResponder={() => true}
            style={[s.root, { opacity: fade }]}
        >
            <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: colorsOpacity }]}>
                {bands.map((color, i) => (
                    <View key={i} style={{ flex: 1, backgroundColor: color }} />
                ))}
            </Animated.View>
            <View pointerEvents="none" style={s.center}>
                <Animated.View style={{ opacity: starsOpacity }}>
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
