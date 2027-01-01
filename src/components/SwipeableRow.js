import React, { useRef, useEffect, useMemo } from 'react';
import { Animated, Dimensions, Easing, StyleSheet, Text, View } from 'react-native';
import { PanGestureHandler, State } from 'react-native-gesture-handler';
import { AddQueueIcon, TrashIcon } from './Icons';
import { usePlayerFrame } from '../context/PlayerFrameContext';
import { haptic } from '../utils/haptics';

const COMMIT_DISTANCE = 72;
const MAX_REVEAL = 108;
// Add (right) and remove (left) each have their own recognizer, so their angles can differ. A recognizer takes a
// touch from the list's scrolling when it travels START across before FAIL_Y up or down: about 45 degrees on both.
// Add has to start at 4 to beat the screen's back swipe (5). Remove has no such rival, so it starts later and
// forgives the wobble at the start of a thumb swipe. A finished add has to be within about 40 degrees of level,
// a finished remove within 45, and a quick flick removes from half the distance.
const RIGHT_COMMIT_RATIO = 1.2;   // tan(40)
const EASE_IN = 10;
const STRETCH = 40;
const REVEAL_FULL = 30;
const LEFT_COMMIT_RATIO = 1.0;    // tan(45)
const ADD_START = 4;
const ADD_FAIL_Y = 4;
// On a screen with a full width back swipe the row has to hold on as long as that swipe does (it gives up at 20
// up or down). Letting go earlier did not scroll the list: it handed the touch to the back swipe, so a slightly
// slanted or quick swipe to add left the playlist. A finished add still has to be within the angle above.
const ADD_FAIL_Y_OVER_BACK = 20;
const REMOVE_START = 12;
const REMOVE_FAIL_Y = 12;
const FLICK_DISTANCE = 36;
const FLICK_VELOCITY = 600;

// Strength of each strip of the soft fade behind the Added badge (smoothstep from 0 to 0.62).
// Radial fade behind the Added badge: stacked ellipses, each a little bigger than the last, all centred on the badge,
// so it is strongest at the centre and fades evenly to every side (it used to be strips that only reached left).
const DIM_LAYERS = 14;
const DIM_RADIUS_X = 86;       // half the width of the biggest ellipse
const DIM_LAYER_ALPHA = 0.07;  // 14 layers stack up to about 0.64 at the centre
const BADGE_CENTER_FROM_BADGE_RIGHT = 26;

export default function SwipeableRow({
    children,
    onSwipeRight,
    onSwipeLeft,
    rightColor = '#7c3aed',
    leftColor = '#dc2626',
    disabled = false,
    // Matches the swiped row's own borderRadius so the color underneath
    // reads as part of the same shape, not a differently-rounded layer
    // behind it.
    radius = 12,
    // The row's own outer margin (every song row uses 14 / 2). The glow,
    // the swipe underlay and the Added badge are placed relative to the
    // visible pill, not the full-width wrapper, so the outline hugs it.
    insetX = 14,
    insetY = 2,
    // Excludes a strip at the left edge from this row's own pan gesture, so
    // a screen-level edge-swipe-back gesture (e.g. leaving a playlist) can
    // claim that zone instead of this row eating it as a queue-swipe. 0 by
    // default; PlaylistDetailScreen passes the same width as its navigator's
    // gestureResponseDistance.
    edgeExclude = 0,
    overBackSwipe = false,
    // The row's own background color. While "Added" shows, a layer of this color is put over the text near the
    // badge (and to its right), so the badge stands out without the title having to be cut short all the time.
    dimColor,
    // Optional list-owned "Added" flash. Without these the row runs its own local flash (screens like All Songs).
    // QueueModal passes `added` and `onAdded`: a row's cell can be rebuilt when a row is inserted above it, which
    // dropped the local Animated value and the badge with it. Held by the list by row key, a rebuild keeps it.
    added,
    onAdded,
}) {
    const translateX = useRef(new Animated.Value(0)).current;
    // Inside the Player's rotated frame the row is drawn sideways, but a pan
    // still reports its translation in screen coordinates: a logical sideways
    // swipe is vertical on the phone. Map it back before it moves the row or
    // decides a commit. Outside the rotated frame this is the identity.
    const frame = usePlayerFrame();
    const rotated = !!frame?.rotated;
    const frameRef = useRef(frame);
    frameRef.current = frame;
    const rotatedRef = useRef(rotated);
    rotatedRef.current = rotated;
    const degRef = useRef(frame?.deg || '90deg');
    degRef.current = frame?.deg || '90deg';
    const mapLogicalX = (dx, dy) => {
        if (!rotatedRef.current) return dx;
        return degRef.current === '-90deg' ? -dy : dy;
    };
    const mapLogicalY = (dx, dy) => {
        if (!rotatedRef.current) return dy;
        return degRef.current === '-90deg' ? dx : -dx;
    };
    // Post-commit feedback — a soft accent-colored GLOW (border + shadow),
    // not a filled color flash. The flash-fill version read as harsh/didn't
    // land well, so this only ever animates `opacity` on a bordered overlay
    // (native-driver-safe, same pattern as the underlays below) rather than
    // introducing any new animated color/shadow properties.
    const rightGlow = useRef(new Animated.Value(0)).current;
    const leftGlow = useRef(new Animated.Value(0)).current;
    const addedTextOpacity = useRef(new Animated.Value(0)).current;
    // The icon + label INSIDE the coloured swipe underlay. Once a swipe
    // commits, the row springs back over that underlay: leaving its content
    // visible made it slide out from under the returning row (the "flash").
    // It is hidden in the same instant as the commit and shown again as soon
    // as the next gesture begins.
    const underlayContentOpacity = useRef(new Animated.Value(1)).current;
    const onSwipeRightRef = useRef(onSwipeRight);
    const onSwipeLeftRef = useRef(onSwipeLeft);
    const onAddedRef = useRef(onAdded);
    useEffect(() => { onSwipeRightRef.current = onSwipeRight; onSwipeLeftRef.current = onSwipeLeft; onAddedRef.current = onAdded; });
    // Real bug found here: "with one swipe, [the row] showed several times"
    // (added to the queue more than once from what read as a single swipe).
    // onHandlerStateChange fires on EVERY state transition, guarded only by
    // "did we just leave ACTIVE" — RNGH can legitimately report ACTIVE more
    // than once for what feels like one continuous gesture (most often when
    // this pan is competing with the enclosing FlatList's own scroll
    // recognizer, which is exactly the context this fired in — a queue
    // list). Without a per-gesture latch, a second ACTIVE→END transition
    // re-fires onSwipeRightRef/onSwipeLeftRef a second time for the same
    // physical swipe. Latched below: fires once, then ignored until the
    // NEXT gesture actually begins.
    const hasFiredRef = useRef(false);

    const onGestureEvent = useRef(
        Animated.event(
            [{ nativeEvent: { translationX: translateX } }],
            { useNativeDriver: true }
        )
    ).current;
    // Each recognizer needs its own event object to drive the same value.
    const onGestureEventLeft = useRef(
        Animated.event(
            [{ nativeEvent: { translationX: translateX } }],
            { useNativeDriver: true }
        )
    ).current;
    // Rotated: the native event is screen-axis, so it is mapped by hand (JS
    // driven; there is no native mapping through a 90 degree transform).
    const onGestureEventRotated = useRef((e) => {
        translateX.setValue(mapLogicalX(e.nativeEvent.translationX || 0, e.nativeEvent.translationY || 0));
    }).current;

    const glowPulse = (val) => {
        val.setValue(0);
        Animated.sequence([
            Animated.timing(val, { toValue: 1, duration: 90, useNativeDriver: true }),
            Animated.timing(val, { toValue: 0, duration: 380, useNativeDriver: true }),
        ]).start();
    };

    const showAddedText = () => {
        // Full opacity in the same frame as the commit (the old 120 ms fade-in
        // read as a flash of the normal row before the badge appeared); the
        // hold and the fade-out afterwards are unchanged.
        addedTextOpacity.setValue(1);
        Animated.sequence([
            Animated.delay(500),
            Animated.timing(addedTextOpacity, { toValue: 0, duration: 300, useNativeDriver: true }),
        ]).start();
    };

    // List-owned flash (QueueModal): the badge is held by row key in the list, so a cell rebuild cannot reset it.
    // `added` true puts it up (and keeps it up after a rebuild); the list drops the key after the hold, and the
    // fade-out runs here.
    const addedWasOnRef = useRef(false);
    useEffect(() => {
        if (added === undefined) return;
        if (added) { addedWasOnRef.current = true; addedTextOpacity.setValue(1); return; }
        if (addedWasOnRef.current) {
            addedWasOnRef.current = false;
            Animated.timing(addedTextOpacity, { toValue: 0, duration: 300, useNativeDriver: true }).start();
        }
    }, [added, addedTextOpacity]);

    const onHandlerStateChange = useRef((e) => {
        if (e.nativeEvent.state === State.BEGAN) {
            hasFiredRef.current = false;
            underlayContentOpacity.setValue(1);
            return;
        }
        if (e.nativeEvent.oldState !== State.ACTIVE) return;
        if (hasFiredRef.current) return;
        // Only a finished swipe counts. A cancelled or failed one (a call, an alert, the system taking
        // the touch) past the distance used to fire the action too; now it just springs back.
        if (e.nativeEvent.state !== State.END) {
            Animated.spring(translateX, { toValue: 0, useNativeDriver: true, friction: 9, tension: 80 }).start();
            return;
        }
        const rawDx = e.nativeEvent.translationX || 0;
        const rawDy = e.nativeEvent.translationY || 0;
        const dx = mapLogicalX(rawDx, rawDy);
        const dy = mapLogicalY(rawDx, rawDy);
        const vx = mapLogicalX(e.nativeEvent.velocityX || 0, e.nativeEvent.velocityY || 0);
        // The spring back starts at the speed the finger left with, so letting go does not feel like a hand-off.
        const velocity = Math.max(-1200, Math.min(1200, vx));
        if (dx > COMMIT_DISTANCE && dx > RIGHT_COMMIT_RATIO * Math.abs(dy) && onSwipeRightRef.current) {
            hasFiredRef.current = true;
            // Hide the underlay's icon/label in the same instant the action
            // commits; the row then springs back over a clean colour.
            underlayContentOpacity.setValue(0);
            // Fire immediately, animate the row back with a quick spring
            // instead of teleporting it via setValue(0).
            haptic.commit();
            onSwipeRightRef.current();
            glowPulse(rightGlow);
            // A list that owns the flash (QueueModal passes onAdded) holds it by key; otherwise use the local one.
            if (onAddedRef.current) { addedTextOpacity.setValue(1); onAddedRef.current(); } else showAddedText();
            Animated.spring(translateX, { toValue: 0, velocity, useNativeDriver: true, friction: 10, tension: 120 }).start();
            return;
        }
        const farEnough = dx < -COMMIT_DISTANCE || (dx < -FLICK_DISTANCE && vx < -FLICK_VELOCITY);
        if (farEnough && -dx > LEFT_COMMIT_RATIO * Math.abs(dy) && onSwipeLeftRef.current) {
            hasFiredRef.current = true;
            // Same clean hand-over on the remove side: the label disappears
            // the moment the row starts sliding away.
            underlayContentOpacity.setValue(0);
            // Fires immediately now too (was waiting for the slide-off
            // animation to finish first, which made it feel slower to
            // respond than the add side). The actual list-removal round
            // trip through TrackPlayer + refresh() already takes longer
            // than this 130ms slide, so firing in parallel doesn't cut the
            // animation short in practice — the row unmounts only once the
            // real data update lands.
            glowPulse(leftGlow);
            haptic.commit();
            onSwipeLeftRef.current();
            // Slides fully off the left edge (not a spring that overshoots
            // and settles), so the row is gone before the gap closes.
            Animated.timing(translateX, { toValue: -(rotatedRef.current ? (frameRef.current?.width || Dimensions.get('window').width) : Dimensions.get('window').width), duration: 190, easing: Easing.in(Easing.cubic), useNativeDriver: true }).start();
            return;
        }
        Animated.spring(translateX, { toValue: 0, velocity, useNativeDriver: true, friction: 9, tension: 80 }).start();
    }).current;

    // Row travel for a given finger travel, one smooth curve: it eases in (no dead stop), follows the finger one to
    // one, then eases into the rubber band (no wall). Sampled finely so no corner can be felt. Native thread.
    const curve = useMemo(() => {
        const travel = (d) => {
            const s = d < 2 * EASE_IN ? (d * d) / (4 * EASE_IN) : d - EASE_IN;
            return s <= MAX_REVEAL ? s : MAX_REVEAL + STRETCH * (1 - Math.exp(-(s - MAX_REVEAL) / STRETCH));
        };
        // Points only where it curves: the ease in, then the rubber band. The middle is a straight line.
        const side = [];
        for (let d = 0; d <= 2 * EASE_IN; d += 2) side.push(d);
        for (let d = MAX_REVEAL + EASE_IN; d <= 320; d += 12) side.push(d);
        const xs = [...side.slice(1).reverse().map(d => -d), ...side];
        return { inputRange: xs, outputRange: xs.map(x => (x < 0 ? (onSwipeLeft ? -travel(-x) : 0) : (onSwipeRight ? travel(x) : 0))) };
    }, [!!onSwipeLeft, !!onSwipeRight]); // eslint-disable-line react-hooks/exhaustive-deps
    const displayX = translateX.interpolate({ ...curve, extrapolate: 'clamp' });

    // Both underlays are always mounted, with opacity interpolated DIRECTLY
    // from translateX (native thread) instead of a JS state variable set
    // from the gesture listener. The JS-state version lagged a frame or two
    // behind the actual native position, which is what showed the wrong
    // side's color for a moment when reversing direction mid-swipe.
    const rightOpacity = translateX.interpolate({ inputRange: [0, REVEAL_FULL], outputRange: [0, 1], extrapolate: 'clamp' });
    const leftOpacity = translateX.interpolate({ inputRange: [-REVEAL_FULL, 0], outputRange: [1, 0], extrapolate: 'clamp' });
    const rightGlowOpacity = rightGlow.interpolate({ inputRange: [0, 1], outputRange: [0, 1] });
    const leftGlowOpacity = leftGlow.interpolate({ inputRange: [0, 1], outputRange: [0, 1] });

    // Previously a narrow fixed-width strip (MAX_REVEAL wide) sitting off to
    // the side with its own rounded corners — it read as a separate floating
    // pill next to the row rather than a background the row was sliding off
    // of. This instead spans the row's own full footprint (same size,
    // matching radius via the `radius` prop) and sits directly underneath
    // it — the row sliding away (its existing displayX transform, unchanged)
    // is what reveals it, the same way Gmail/Mail's swipe actions work.
    // Nothing about the underlay itself needs to grow or scale anymore;
    // there's no separate fill layer, no transform-origin math — just a
    // solid color the row slides off of. The icon/text still fade in via
    // the opacity interpolations above so they don't pop in instantly.
    // Outline sits just outside the pill (2px), same corner shape plus
    // the 2px, so it reads as a thin ring around it with no empty walls.
    const GLOW_OUT = 2;
    const glowBox = {
        left: insetX - GLOW_OUT, right: insetX - GLOW_OUT,
        top: insetY - GLOW_OUT, bottom: insetY - GLOW_OUT,
        borderRadius: radius + GLOW_OUT,
    };
    // Logical (as drawn) offsets to screen offsets: inside the rotated Player frame a sideways swipe is vertical
    // on the phone.
    const offsets = (activeX, failX, failY) => {
        if (!rotated) return { activeOffsetX: activeX, failOffsetX: failX, failOffsetY: [-failY, failY] };
        const turn = ([lo, hi]) => (frame?.deg === '-90deg' ? [-hi, -lo] : [lo, hi]);
        return { activeOffsetY: turn(activeX), failOffsetY: turn(failX), failOffsetX: [-failY, failY] };
    };
    const handlerProps = {
        onHandlerStateChange,
        hitSlop: edgeExclude ? { left: -edgeExclude } : undefined,
    };
    return (
        <View style={styles.wrap}>
            {onSwipeRight && (
                <Animated.View style={[styles.underlay, { left: insetX, right: insetX, top: insetY, bottom: insetY, backgroundColor: rightColor, borderRadius: radius, opacity: rightOpacity }]}>
                    <Animated.View style={[styles.underlayContent, styles.underlayContentLeft, { opacity: underlayContentOpacity }]}>
                        <AddQueueIcon size={15} color="#fff" />
                        <Text style={styles.underlayText}>Next</Text>
                    </Animated.View>
                </Animated.View>
            )}
            {onSwipeLeft && (
                <Animated.View style={[styles.underlay, { left: insetX, right: insetX, top: insetY, bottom: insetY, backgroundColor: leftColor, borderRadius: radius, opacity: leftOpacity }]}>
                    <Animated.View style={[styles.underlayContent, styles.underlayContentRight, { opacity: underlayContentOpacity }]}>
                        <Text style={styles.underlayText}>Remove</Text>
                        <TrashIcon size={15} color="#fff" />
                    </Animated.View>
                </Animated.View>
            )}
            {/* Outer: remove. Inner: add. A side without an action gets offsets it can never reach. */}
            <PanGestureHandler
                {...handlerProps}
                enabled={!disabled && !!onSwipeLeft}
                onGestureEvent={rotated ? onGestureEventRotated : onGestureEventLeft}
                {...offsets([-REMOVE_START, 9999], [-9999, 6], REMOVE_FAIL_Y)}
            >
                <Animated.View>
                    <PanGestureHandler
                        {...handlerProps}
                        enabled={!disabled && !!onSwipeRight}
                        onGestureEvent={rotated ? onGestureEventRotated : onGestureEvent}
                        {...offsets([-9999, ADD_START], [-6, 9999], overBackSwipe ? ADD_FAIL_Y_OVER_BACK : ADD_FAIL_Y)}
                    >
                        <Animated.View style={{ transform: [{ translateX: displayX }] }}>
                            {children}
                            {onSwipeRight && (
                                <Animated.View pointerEvents="none" style={[styles.glow, glowBox, { borderColor: rightColor, shadowColor: rightColor, opacity: rightGlowOpacity }]} />
                            )}
                            {onSwipeLeft && (
                                <Animated.View pointerEvents="none" style={[styles.glow, glowBox, { borderColor: leftColor, shadowColor: leftColor, opacity: leftGlowOpacity }]} />
                            )}
                            {onSwipeRight && dimColor ? (
                                <Animated.View pointerEvents="none" style={[styles.addedDim, {
                                    right: 80 + insetX - 14 + BADGE_CENTER_FROM_BADGE_RIGHT - DIM_RADIUS_X, top: insetY, bottom: insetY, opacity: addedTextOpacity,
                                }]}>
                                    {Array.from({ length: DIM_LAYERS }, (_, k) => {
                                        const f = (k + 1) / DIM_LAYERS;
                                        return <View key={k} style={{ position: 'absolute', width: 2 * DIM_RADIUS_X * f, height: `${Math.round(170 * f)}%`, borderRadius: 999, backgroundColor: dimColor, opacity: DIM_LAYER_ALPHA }} />;
                                    })}
                                </Animated.View>
                            ) : null}
                            {onSwipeRight && (
                                <Animated.View pointerEvents="none" style={[styles.addedBadgeZone, { right: 80 + insetX - 14, opacity: addedTextOpacity }]}>
                                    <View style={[styles.addedBadge, { backgroundColor: rightColor }]}>
                                        <Text style={styles.addedText}>Added</Text>
                                    </View>
                                </Animated.View>
                            )}
                        </Animated.View>
                    </PanGestureHandler>
                </Animated.View>
            </PanGestureHandler>
        </View>
    );
}

const styles = StyleSheet.create({
    wrap: { position: 'relative' },
    underlay: {
        ...StyleSheet.absoluteFillObject,
        justifyContent: 'center',
    },
    underlayContent: {
        ...StyleSheet.absoluteFillObject,
        flexDirection: 'row', alignItems: 'center',
        paddingHorizontal: 20, gap: 6,
    },
    underlayContentLeft: { justifyContent: 'flex-start' },
    underlayContentRight: { justifyContent: 'flex-end' },
    underlayText: { color: '#fff', fontSize: 12, fontWeight: '700' },
    // Static border + shadow — only `opacity` is ever animated (native-driver
    // safe), same principle as the underlay opacity interpolations above.
    glow: {
        position: 'absolute',
        borderWidth: 1.5,
        shadowOffset: { width: 0, height: 0 },
        shadowRadius: 5,
        shadowOpacity: 0.55,
    },
    // Was right:56 — sat close enough to the row's own trailing play-count
    // text (see AllSongsScreen/PlaylistDetailScreen's playCount style) that
    // the two could visually collide. Pushed further left for clearance.
    addedBadgeZone: {
        position: 'absolute', top: 0, bottom: 0, right: 80,
        justifyContent: 'center', alignItems: 'flex-end',
    },
    addedBadge: {
        paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8,
    },
    // About where the title used to be cut off for the badge, and everything to the right of it.
    addedDim: { position: 'absolute', width: 2 * DIM_RADIUS_X, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
    addedText: { color: '#fff', fontSize: 11, fontWeight: '700' },
});
