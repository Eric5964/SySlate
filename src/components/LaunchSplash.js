import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Image, Animated, Easing, StyleSheet, useWindowDimensions } from 'react-native';
import AudioEngine from '../native/AudioEngine';
import { getAppIconColors } from '../utils/appIcons';
import { mixHex } from '../utils/color';
import { TURN_MS, easeTurn, settleMs, ringPose, RING_DEGREES } from '../utils/splashMotion';
import STARS, { ART_SIZE } from '../utils/starsImage';

const LAUNCH_BG = '#0a0a0a';
const FADE_OUT_MS = 220;
const BANDS = 32;
const RING_RADIUS = 146;   // of the 512 artwork; the stars sit 126 to 175 from the middle on the icon

// Full-screen launch cover: plain native-launch black first, then the chosen
// icon's top-to-bottom colors and stars fade in, and the stars turn while the app
// loads (see splashMotion). When visible turns false the stars finish their turn,
// settle into the icon's layout, and the cover fades out and unmounts.
export default function LaunchSplash({ visible }) {
    const { width } = useWindowDimensions();
    const [mounted, setMounted] = useState(true);
    const [iconName, setIconName] = useState(null);
    const colorsOpacity = useRef(new Animated.Value(0)).current;
    const starsOpacity = useRef(new Animated.Value(0)).current;
    const fade = useRef(new Animated.Value(1)).current;
    const spin = useRef(new Animated.Value(0)).current;   // in turns
    const settle = useRef(new Animated.Value(0)).current; // 0 = shared circle, 1 = icon layout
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

    // The turning is tied to the cover being there at all, not to loading: the settle below takes it over.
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
            settle.setValue(0);
            return undefined;
        }
        let cancelled = false;
        let anim = null;
        // Whatever happens to the animations, the cover must not stay over the app.
        const giveUp = setTimeout(() => setMounted(false), 1500);
        spin.stopAnimation((value) => {
            if (cancelled) return;
            const turns = value % 1;
            const ms = settleMs(turns);
            spin.setValue(turns);
            anim = Animated.parallel([
                Animated.timing(spin, { toValue: 1, duration: ms, easing: Easing.out(Easing.sin), useNativeDriver: true }),
                Animated.timing(settle, { toValue: 1, duration: ms, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
                Animated.timing(fade, { toValue: 0, duration: FADE_OUT_MS, delay: ms - 120, easing: Easing.out(Easing.quad), useNativeDriver: true }),
            ]);
            anim.start(({ finished }) => { if (finished) setMounted(false); });
        });
        return () => { cancelled = true; clearTimeout(giveUp); if (anim) anim.stop(); };
    }, [visible, fade, spin, settle]);

    const rotate = useMemo(() => spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }), [spin]);

    if (!mounted) return null;

    const starsSize = Math.round(width * 0.45);
    const unit = starsSize / ART_SIZE;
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
                    <View style={{ width: starsSize, height: starsSize }}>
                        {STARS.map((star, i) => {
                            const pose = ringPose(star.cx, star.cy, ART_SIZE, RING_RADIUS, RING_DEGREES[i]);
                            const to = (from, end) => settle.interpolate({ inputRange: [0, 1], outputRange: [from, end] });
                            return (
                                // The layer carries the star round the middle; the star turns back by as much, so only its place changes.
                                <Animated.View key={i} style={[StyleSheet.absoluteFill, { transform: [{ rotate: to(`${pose.turn}deg`, '0deg') }] }]}>
                                    <Animated.Image
                                        source={{ uri: star.uri }}
                                        style={{
                                            position: 'absolute', left: star.x * unit, top: star.y * unit,
                                            width: star.w * unit, height: star.h * unit,
                                            transform: [
                                                { translateX: to(pose.x * unit, 0) },
                                                { translateY: to(pose.y * unit, 0) },
                                                { rotate: to(`${-pose.turn}deg`, '0deg') },
                                            ],
                                        }}
                                    />
                                </Animated.View>
                            );
                        })}
                    </View>
                </Animated.View>
            </View>
        </Animated.View>
    );
}

const s = StyleSheet.create({
    root: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: LAUNCH_BG },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
