import React, { useRef, useState, useEffect } from 'react';
import { View, Animated, StyleSheet, Dimensions, Modal, PanResponder, useWindowDimensions } from 'react-native';
import { PanGestureHandler, State } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../context/ThemeContext';
import { usePlayerFrame } from '../context/PlayerFrameContext';
import { useCorners } from '../utils/corners';

const { height: SCREEN_H } = Dimensions.get('window');

// One shared height for every half-screen pop-up in the app (Queue, EQ,
// New EQ Preset, Import Settings, the playlist long-press menu) so they all
// feel like the same component family.
export const SHEET_HEIGHT = Math.round(SCREEN_H * (2 / 3));
// Landscape only: the sheet may never run into the status bar / top edge. The
// cap leaves the top inset (or 12 pt on devices that report none) plus an 8 pt
// gap, and is the same rule `useSheetBottomPad` uses below.
const SHEET_TOP_GAP = 12;
const SHEET_EDGE_GAP = 8;
const landscapeCap = (h, topInset = SHEET_TOP_GAP) => Math.max(0, Math.round(h - Math.max(topInset, SHEET_TOP_GAP) - SHEET_EDGE_GAP));

// Swipe-down-to-close lives ONLY on the small handle strip at the top, not
// on the whole sheet, so it never has to arbitrate against scrollable
// content underneath (Queue's ScrollView, etc). The handle's gesture is
// bound straight onto `translateY` — the SAME Animated.Value the open/close
// effect below already drives — and animates ONLY `transform`. That's the
// direct fix for the crash that killed the old handle gesture
// ("expected onGestureHandlerEvent listener to be a function" from mixing
// a native-driven `transform` with a non-native `height` in one style
// object): this version never touches `height` or any other non-native
// property from the gesture path, so there's nothing to mix.
const CLOSE_COMMIT_DISTANCE = 70; // lower = easier to trigger = "less resistance"
const CLOSE_VELOCITY = 1.1;
// `expandable` sheets have three resting places: full screen, normal and closed. The sheet follows the finger
// continuously (up and down) and, on release, lands on one of them by distance and speed, so it feels like one
// object instead of jumping between states. It is always laid out full screen and slid down by (screen - normal
// height) while normal, so the movement stays on `transform` (native driver); the content padding that keeps the
// buttons above the visible edge is a separate, JS-driven value on its own wrapper view (never mixed into one style).
const EXPAND_COMMIT_DISTANCE = 50;
const EXPAND_VELOCITY = 0.9;

// For sheets whose content scrolls: the parent makes a guard, passes it as `guard`, and its scroll view reports
// `guard.current.atTop` (offset <= 2) and uses `contentDragging` for `scrollEnabled={!contentDragging}`. With that, a
// downward drag that starts on the content while the list is at the top moves the sheet (swipe away from anywhere,
// not only the handle); anywhere else the list scrolls as usual. `guard.current.isBlocked` can veto it (the queue
// uses that while a row is being picked up).
export function useSheetGuard() {
    const guard = useRef({ atTop: true, isBlocked: null, onContentDrag: null });
    const [contentDragging, setContentDragging] = useState(false);
    guard.current.onContentDrag = setContentDragging;
    return { guard, contentDragging };
}

// Sheets whose list pads itself (`selfPadded`) use this as the list's bottom padding: the sheet is laid out
// full height in portrait (or at the landscape cap below) and, in portrait, slid down while normal, so the last
// rows need the hidden part as extra room to be scrollable into view.
//
// A rotated Player has no collapsed state and no dead space below its list:
// the list itself runs to the sheet's bottom edge and only carries enough
// bottom padding for the safe area, so the last row can reach the edge.
export function useSheetBottomPad(normalHeight) {
    const frame = usePlayerFrame();
    const { width, height: h } = useWindowDimensions();
    if (frame?.rotated) {
        return Math.max(0, Math.round(frame.insets.bottom || 0)) + 8;
    }
    const nh = normalHeight != null ? normalHeight : Math.round(h * (2 / 3));
    const laidOutHeight = width > h ? landscapeCap(h) : h;
    return Math.max(0, laidOutHeight - nh);
}

// selfPadded: the content is NOT squeezed above the visible edge by a padding wrapper. Its list fills the whole
// sheet and pads its own end (`useSheetBottomPad`), so while the sheet is dragged up the rows below the normal edge are
// already there instead of appearing only when the finger lifts.
export default function BottomSheet({ visible, onClose, header, children, height: normalHeightProp, expandable = false, footer = null, guard = null, selfPadded = false }) {
    const { base } = useTheme();
    const frame = usePlayerFrame();
    const corner = useCorners();
    // The Player draws its content in its own frame. When that frame is the
    // rotated landscape one, the sheet is rendered inline inside it (no RN
    // Modal, which would be drawn in portrait window coordinates) and every
    // size below uses the frame's logical width/height and its virtual
    // landscape insets.
    const rotated = !!frame?.rotated;
    const insets = useSafeAreaInsets();
    const { width: winW, height: winH } = useWindowDimensions();
    const frameW = rotated ? frame.width : winW;
    const frameH = rotated ? frame.height : winH;
    const frameInsets = rotated ? frame.insets : insets;
    const isLandscape = !rotated && winW > winH;
    // Rotated has no absolute window to read from; its logical screen is the
    // frame itself (short side tall, long side wide).
    const normalHeight = normalHeightProp != null
        ? normalHeightProp
        : Math.round((rotated ? frameH : winH) * (2 / 3));
    // Landscape only: the sheet is capped below the top edge. An expandable
    // sheet opens already at that cap and has no collapsed state (there is
    // nothing more to expand into); a non-expandable one uses its content
    // height if that is shorter than the cap. Portrait keeps the exact old
    // height and collapsed behaviour. Rotated uses the frame's logical height
    // with a 24 pt top gap.
    const cap = rotated
        ? Math.max(0, frameH - 24)
        : landscapeCap(winH, insets.top);
    const height = rotated
        ? Math.min(expandable ? cap : normalHeight, cap)
        : isLandscape
            ? Math.min(expandable ? cap : normalHeight, cap)
            : (expandable ? winH : normalHeight);
    const collapsedOffset = expandable && !isLandscape && !rotated ? Math.max(0, height - normalHeight) : 0;
    // Landscape (and the rotated frame) has no expand step, so the up-drag /
    // release logic is the ordinary close-only one there.
    const effectiveExpandable = expandable && !isLandscape && !rotated;
    // Keep the sheet a readable column on a wide screen instead of stretching
    // it edge to edge; the backdrop still covers the whole screen. Landscape
    // and the rotated frame stay inside the side safe areas.
    const sheetWidth = rotated
        ? Math.min(frameW - frameInsets.left - frameInsets.right, 640)
        : isLandscape
            ? Math.min(winW - insets.left - insets.right, 640)
            : Math.min(winW, 560);
    const sheetLeft = rotated
        ? Math.round(frameInsets.left + Math.max(0, (frameW - frameInsets.left - frameInsets.right - sheetWidth) / 2))
        : isLandscape
            ? Math.round(insets.left + Math.max(0, (winW - insets.left - insets.right - sheetWidth) / 2))
            : Math.max(0, Math.round((winW - sheetWidth) / 2));
    // Gesture coordinates are screen-axis. Inside the rotated frame a logical
    // downward drag is horizontal on the physical screen, so every handle /
    // content drag is mapped through the frame's rotation before it drives
    // the sheet (which moves in the frame's logical coordinates).
    const rotatedRef = useRef(rotated);
    rotatedRef.current = rotated;
    const degRef = useRef(rotated ? frame.deg : '90deg');
    degRef.current = rotated ? frame.deg : '90deg';
    const mapLogical = (tx, ty) => {
        if (!rotatedRef.current) return { x: tx, y: ty };
        return degRef.current === '-90deg'
            ? { x: -ty, y: tx }
            : { x: ty, y: -tx };
    };
    const backdropOpacity = useRef(new Animated.Value(0)).current;
    const translateY = useRef(new Animated.Value(height)).current;
    const expandNative = useRef(new Animated.Value(collapsedOffset)).current;   // transform
    const contentPad = useRef(new Animated.Value(collapsedOffset)).current;     // JS driven
    const topPad = useRef(new Animated.Value(0)).current;                       // JS driven
    const expandedRef = useRef(false);
    const [footerH, setFooterH] = useState(0);
    const api = useRef({});
    api.current.setExpanded = (flag, velocity = 0) => {
        expandedRef.current = flag;
        Animated.parallel([
            Animated.spring(expandNative, { toValue: flag ? 0 : collapsedOffset, velocity, useNativeDriver: true, friction: 11, tension: 90 }),
            Animated.timing(contentPad, { toValue: flag ? 0 : collapsedOffset, duration: 260, useNativeDriver: false }),
            Animated.timing(topPad, { toValue: flag ? insets.top : 0, duration: 260, useNativeDriver: false }),
        ]).start();
    };
    api.current.expandable = effectiveExpandable;
    // How far the finger has dragged the sheet from where it rests. Up is allowed only for expandable sheets
    // (limited to the full-screen position); for the others pulling up does nothing.
    const dragY = useRef(new Animated.Value(0)).current;
    const dragFree = useRef(dragY.interpolate(collapsedOffset > 0
        ? { inputRange: [-collapsedOffset, 0, 1000], outputRange: [-collapsedOffset, 0, 1000], extrapolate: 'clamp' }
        : { inputRange: [0, 1000], outputRange: [0, 1000], extrapolate: 'clamp' })).current;
    const offsetTotal = useRef(Animated.add(expandNative, dragFree).interpolate({ inputRange: [0, 4000], outputRange: [0, 4000], extrapolateLeft: 'clamp' })).current;
    const sheetY = useRef(Animated.add(translateY, offsetTotal)).current;
    // The pinned footer fades only when the sheet is on its way out (below its normal place), not while it grows.
    const belowNormal = useRef(Animated.add(offsetTotal, -collapsedOffset).interpolate({ inputRange: [0, 4000], outputRange: [0, 4000], extrapolateLeft: 'clamp' })).current;
    const footerOpacity = useRef(Animated.add(translateY, belowNormal).interpolate({ inputRange: [0, 140], outputRange: [1, 0], extrapolate: 'clamp' })).current;
    const [mounted, setMounted] = useState(visible);
    const backdropStart = useRef({ x: 0, y: 0 });
    const onCloseRef = useRef(onClose);
    useEffect(() => { onCloseRef.current = onClose; });

    useEffect(() => {
        if (visible) {
            setMounted(true);
            translateY.setValue(height);
            dragY.setValue(0);
            expandedRef.current = false;
            expandNative.setValue(collapsedOffset);
            contentPad.setValue(collapsedOffset);
            topPad.setValue(0);
            backdropOpacity.setValue(0);
            Animated.parallel([
                Animated.timing(backdropOpacity, { toValue: 1, duration: 200, useNativeDriver: true }),
                Animated.spring(translateY, { toValue: 0, useNativeDriver: true, friction: 9, tension: 65 }),
            ]).start();
        } else if (mounted) {
            Animated.parallel([
                Animated.timing(backdropOpacity, { toValue: 0, duration: 180, useNativeDriver: true }),
                Animated.timing(translateY, { toValue: height, duration: 200, useNativeDriver: true }),
            // `finished` matters: closing then reopening quickly interrupts this animation, and its
            // callback used to unmount the sheet that was just being shown again.
            ]).start(({ finished }) => { if (finished) setMounted(false); });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visible]);

    // A rotation while the sheet is open changes its height and resting
    // offset. Put the sheet back on the new resting place instead of leaving
    // it floating at the old screen's coordinates.
    useEffect(() => {
        if (!mounted || !visible || expandedRef.current) return;
        expandNative.setValue(collapsedOffset);
        contentPad.setValue(collapsedOffset);
    }, [collapsedOffset, height, mounted, visible]);

    // One release routine for the handle and for a drag that started on the content. dy: pixels moved (down is
    // positive), vy: pixels per second.
    api.current.release = (dy, vy) => {
        const base0 = api.current.expandable && !expandedRef.current ? collapsedOffset : 0;
        const y = Math.max(0, base0 + dy);                  // where the sheet is right now (0 = full screen)
        // Hand the finger's position over to the resting value, so nothing jumps.
        expandNative.setValue(y);
        dragY.setValue(0);
        const closeIt = () => {
            Animated.parallel([
                Animated.timing(backdropOpacity, { toValue: 0, duration: 180, useNativeDriver: true }),
                Animated.timing(translateY, { toValue: height, duration: 200, useNativeDriver: true }),
            ]).start(() => { setMounted(false); onCloseRef.current?.(); });
        };
        const fromFull = api.current.expandable && expandedRef.current;
        if (api.current.expandable) {
            if (fromFull) {
                if (dy > collapsedOffset + CLOSE_COMMIT_DISTANCE || vy > CLOSE_VELOCITY * 2500) { closeIt(); return; }
                if (dy > CLOSE_COMMIT_DISTANCE || vy > CLOSE_VELOCITY * 1000) { api.current.setExpanded(false, vy / 1000); return; }
                api.current.setExpanded(true, vy / 1000);
                return;
            }
            if (dy < -EXPAND_COMMIT_DISTANCE || vy < -EXPAND_VELOCITY * 1000) { api.current.setExpanded(true, vy / 1000); return; }
            if (dy > CLOSE_COMMIT_DISTANCE || vy > CLOSE_VELOCITY * 1000) { closeIt(); return; }
            api.current.setExpanded(false, vy / 1000);
            return;
        }
        if (dy > CLOSE_COMMIT_DISTANCE || vy > CLOSE_VELOCITY * 1000) { closeIt(); return; }
        Animated.spring(expandNative, { toValue: 0, velocity: vy / 1000, useNativeDriver: true, friction: 9, tension: 80 }).start();
    };

    const onHandleGestureEvent = useRef(
        Animated.event(
            [{ nativeEvent: { translationY: dragY } }],
            { useNativeDriver: true }
        )
    ).current;
    // Rotated: translation is screen-axis, so it is mapped to the frame's
    // logical Y before moving the sheet. JS-driven here on purpose (there is
    // no native mapping for a 90 degree turn).
    const onHandleGestureEventRotated = useRef((e) => {
        const l = mapLogical(e.nativeEvent.translationX || 0, e.nativeEvent.translationY || 0);
        dragY.setValue(l.y);
    }).current;

    const onHandleStateChange = useRef((e) => {
        if (e.nativeEvent.oldState !== State.ACTIVE) return;
        const l = mapLogical(e.nativeEvent.translationX || 0, e.nativeEvent.translationY || 0);
        const v = mapLogical(e.nativeEvent.velocityX || 0, e.nativeEvent.velocityY || 0);
        api.current.release(l.y, v.y);
    }).current;

    // A downward drag that starts on the content while its list is at the top moves the sheet.
    const contentPan = useRef(PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponderCapture: (_e, g) => {
            const gd = guard?.current;
            if (!gd || !gd.atTop) return false;
            if (gd.isBlocked && gd.isBlocked()) return false;
            const l = mapLogical(g.dx || 0, g.dy || 0);
            return l.y > 8 && l.y > Math.abs(l.x) * 1.6;
        },
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => { guard?.current?.onContentDrag?.(true); },
        onPanResponderMove: (_e, g) => { const l = mapLogical(g.dx || 0, g.dy || 0); dragY.setValue(l.y - 8); },
        onPanResponderRelease: (_e, g) => { guard?.current?.onContentDrag?.(false); const l = mapLogical(g.dx || 0, g.dy || 0); const v = mapLogical(g.vx || 0, g.vy || 0); api.current.release(l.y - 8, v.y * 1000); },
        onPanResponderTerminate: (_e, g) => { guard?.current?.onContentDrag?.(false); const l = mapLogical(g.dx || 0, g.dy || 0); const v = mapLogical(g.vx || 0, g.vy || 0); api.current.release(l.y - 8, v.y * 1000); },
    })).current;

    if (!mounted) return null;

    const content = (
        <>
            <Animated.View
                style={[s.overlay, { opacity: backdropOpacity }]}
                onStartShouldSetResponder={() => true}
                onResponderGrant={e => { backdropStart.current = { x: e.nativeEvent.pageX, y: e.nativeEvent.pageY }; }}
                onResponderRelease={e => {
                    const dx = Math.abs(e.nativeEvent.pageX - backdropStart.current.x);
                    const dy = Math.abs(e.nativeEvent.pageY - backdropStart.current.y);
                    if (dx < 10 && dy < 10) onClose();
                }}
            />
            <Animated.View style={[s.sheet, {
                left: sheetLeft,
                width: sheetWidth,
                height,
                // Rotated: the list must run all the way to the sheet's
                // bottom edge. Any breathing room belongs in the list's own
                // contentContainerStyle, never as dead space below it.
                paddingBottom: rotated ? 0 : (footer ? 0 : 34),
                backgroundColor: base.surface,
                borderTopLeftRadius: corner('sheet', 24),
                borderTopRightRadius: corner('sheet', 24),
                transform: [{ translateY: sheetY }],
            }]}>
                <Animated.View style={{ paddingTop: topPad }}>
                    <PanGestureHandler
                        onGestureEvent={rotated ? onHandleGestureEventRotated : onHandleGestureEvent}
                        onHandlerStateChange={onHandleStateChange}
                        activeOffsetX={rotated ? (frame.deg === '-90deg' ? [-1000, 8] : [-8, 1000]) : undefined}
                        activeOffsetY={rotated ? undefined : (effectiveExpandable ? [-8, 8] : [-1000, 8])}
                        failOffsetX={rotated ? undefined : [-20, 20]}
                    >
                        <Animated.View style={s.handleZone}>
                            <View style={[s.handleBar, { backgroundColor: base.border }]} />
                            <View style={s.headerZone}>{header}</View>
                        </Animated.View>
                    </PanGestureHandler>
                </Animated.View>
                <Animated.View style={{ flex: 1, paddingBottom: selfPadded ? 0 : contentPad }} {...(guard ? contentPan.panHandlers : {})}>
                    <View style={{ flex: 1, paddingBottom: footer ? footerH : 0 }}>
                        {children}
                    </View>
                </Animated.View>
            </Animated.View>
            {footer ? (
                // Pinned to the bottom of the SCREEN, not part of the moving sheet: it stays put while the
                // sheet is dragged or expanded and only fades as the sheet leaves (or arrives).
                <Animated.View
                    onLayout={(e) => setFooterH(e.nativeEvent.layout.height)}
                    style={[s.footer, { left: sheetLeft, width: sheetWidth, backgroundColor: base.surface, borderTopColor: base.border, paddingBottom: Math.max(frameInsets.bottom, 12) + 6, opacity: footerOpacity }]}
                >
                    {footer}
                </Animated.View>
            ) : null}
        </>
    );

    if (rotated) {
        // Inside the rotated Player frame: a plain absolute layer, not a
        // Modal. A Modal is placed by the portrait window and would appear
        // unrotated over the sideways Player.
        return (
            <View style={[StyleSheet.absoluteFill, { zIndex: 300 }]}>
                {content}
            </View>
        );
    }

    return (
        <Modal
            visible
            transparent
            animationType="none"
            onRequestClose={onClose}
            supportedOrientations={['portrait', 'landscape', 'landscape-left', 'landscape-right']}
        >
            {content}
        </Modal>
    );
}

const s = StyleSheet.create({
    overlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.65)' },
    sheet: { position: 'absolute', bottom: 0, backgroundColor: '#0f0f0f', borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingBottom: 34, overflow: 'hidden' },
    handleZone: { width: '100%', alignItems: 'center', paddingTop: 12, paddingBottom: 14, gap: 8 },
    headerZone: { width: '100%', alignItems: 'flex-start' },
    footer: { position: 'absolute', bottom: 0, paddingHorizontal: 20, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth },
    handleBar: { width: 36, height: 4, borderRadius: 2, backgroundColor: '#333' },
});
