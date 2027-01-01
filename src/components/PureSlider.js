import React, { useRef, useEffect } from 'react';
import { View, PanResponder, StyleSheet } from 'react-native';
import { isScrolling } from '../utils/scrollGuard';
import { usePlayerFrame } from '../context/PlayerFrameContext';
import { haptic } from '../utils/haptics';

export default function PureSlider({
    minimumValue = 0, maximumValue = 1, step = 0.5, value = 0,
    onValueChange, onSlidingComplete,
    // Held still for a while: fires once, the touch is dropped and the value goes back to what it was before the touch.
    onLongPress,
    minimumTrackTintColor = '#7c3aed',
    maximumTrackTintColor = '#222',
    thumbTintColor = '#7c3aed',
    disabled = false,
    // Sliders on a scrolling page (Settings): a touch moves the slider right
    // away, as usual, but not while the page itself is moving (scroll speed
    // above a few pixels per second), and an up-down swipe is left to the
    // page: only a mostly sideways drag, or a plain tap, changes the value.
    guardScroll = false,
    style,
}) {
    const containerRef = useRef(null);
    const layoutRef = useRef({ pageX: 0, width: 1 });
    // Inside the Player's rotated frame the slider is drawn sideways, so its
    // logical track runs along the physical screen's other axis. The layout
    // and every touch are mapped back to that logical X before the value is
    // computed. Outside the rotated frame this is the identity.
    const frame = usePlayerFrame();
    const frameRef = useRef(frame);
    frameRef.current = frame;
    const valRef = useRef(value);
    const engaged = useRef(false);
    const holdTimer = useRef(null);
    const handedOver = useRef(false);
    const pendingTouch = useRef(false);
    const startXY = useRef({ x: 0, y: 0 });
    const tapStart = useRef(null);
    const panClaimsTouch = useRef(false);
    const clearHold = () => { if (holdTimer.current) { clearTimeout(holdTimer.current); holdTimer.current = null; } };
    useEffect(() => clearHold, []);
    // Keep ALL props fresh — avoids stale closure in PanResponder
    const propsRef = useRef({ onValueChange, onSlidingComplete, onLongPress, minimumValue, maximumValue, step, disabled, value, guardScroll });
    useEffect(() => {
        propsRef.current = { onValueChange, onSlidingComplete, onLongPress, minimumValue, maximumValue, step, disabled, value, guardScroll };
    });

    const measure = () => {
        const f = frameRef.current;
        if (f?.rotated) {
            // measureInWindow reports the drawn (rotated) rectangle: its
            // screen-Y extent is the slider's logical width.
            containerRef.current?.measureInWindow((_x, y, _w, h) => {
                const start = f.deg === '-90deg' ? f.width - (y + h) : y;
                layoutRef.current = { pageX: start, width: h || 1, rotated: true, deg: f.deg, frameW: f.width };
            });
            return;
        }
        containerRef.current?.measure((_x, _y, w, _h, pageX) => {
            layoutRef.current = { pageX: pageX ?? 0, width: w || 1, rotated: false };
        });
    };
    // A rotation while a sheet is open changes the drawn rectangle: measure
    // again so the value still follows the finger.
    useEffect(() => { measure(); }, [frame?.rotated, frame?.deg, frame?.width]);

    // The touch position along the slider's logical track. Screen-axis inside
    // the rotated frame; the same coordinate the measured layout uses.
    const trackX = (ev) => {
        const l = layoutRef.current;
        if (!l.rotated) return ev.pageX;
        return l.deg === '-90deg' ? l.frameW - ev.pageY : ev.pageY;
    };

    const computeVal = (pageX) => {
        const { minimumValue: mn, maximumValue: mx, step: st } = propsRef.current;
        const ratio = (pageX - layoutRef.current.pageX) / layoutRef.current.width;
        let v = mn + ratio * (mx - mn);
        v = Math.max(mn, Math.min(mx, v));
        if (st > 0) v = Math.round((v - mn) / st) * st + mn;
        return Math.round(v * 1000) / 1000;
    };
    const apply = (pageX) => {
        valRef.current = computeVal(pageX);
        propsRef.current.onValueChange?.(valRef.current);
    };

    // Guarded sliders do not claim the touch on contact, so taps are picked up here instead. A sideways drag
    // is claimed by the PanResponder below; panClaimsTouch keeps the same touch from also counting as a tap.
    const onTouchStart = (e) => {
        panClaimsTouch.current = false;
        const p = propsRef.current;
        if (!p.guardScroll || p.disabled) { tapStart.current = null; return; }
        const ne = e.nativeEvent;
        tapStart.current = { x: ne.pageX, y: ne.pageY, scrolling: isScrolling(), moved: false };
    };
    const onTouchMove = (e) => {
        const t = tapStart.current;
        if (!t) return;
        const ne = e.nativeEvent;
        if (Math.hypot(ne.pageX - t.x, ne.pageY - t.y) > 8) t.moved = true;
    };
    const onTouchEnd = (e) => {
        const t = tapStart.current;
        tapStart.current = null;
        const p = propsRef.current;
        if (!t || t.moved || t.scrolling || panClaimsTouch.current || p.disabled || !p.guardScroll) return;
        const ne = e.nativeEvent;
        if (Math.hypot(ne.pageX - t.x, ne.pageY - t.y) > 8 || isScrolling()) return;
        measure();
        const v = computeVal(trackX(ne));
        valRef.current = v;
        p.onValueChange?.(v);
        p.onSlidingComplete?.(v);
    };
    const onTouchCancel = () => { tapStart.current = null; };

    const pan = useRef(PanResponder.create({
        // Per-preset lock (premade EQ bands shouldn't be draggable, only
        // custom ones) — reads propsRef so a `disabled` prop change takes
        // effect immediately without needing to recreate the PanResponder.
        // Plain sliders (sheets, EQ bands) grab the touch at once, ahead of
        // any scroll view. Guarded sliders claim nothing on touch down: they take it only once the finger
        // has clearly moved sideways, so the page still scrolls when a touch starts on a slider.
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: () => !propsRef.current.guardScroll && !propsRef.current.disabled,
        onMoveShouldSetPanResponder: (_e, g) => {
            const p = propsRef.current;
            return !!p.guardScroll && !p.disabled && !isScrolling()
                && Math.abs(g.dx) > 5 && Math.abs(g.dx) > Math.abs(g.dy) * 1.3;
        },
        onMoveShouldSetPanResponderCapture: () => !propsRef.current.guardScroll && !propsRef.current.disabled,
        // Once the slider is moving the page must not take the touch away.
        onPanResponderTerminationRequest: () => !engaged.current,
        onPanResponderGrant: (e) => {
            if (propsRef.current.disabled) return;
            haptic.select();
            measure();
            engaged.current = false;
            clearHold();
            handedOver.current = false;
            if (propsRef.current.guardScroll) {
                // Reached here from onMoveShouldSetPanResponder: it is a sideways drag, so move the slider.
                panClaimsTouch.current = true;
                engaged.current = true;
                return;
            }
            if (propsRef.current.onLongPress) {
                // Nothing moves yet: a hold opens the typed-value prompt, a drag or a tap moves the slider as usual.
                startXY.current = { x: e.nativeEvent.pageX, y: e.nativeEvent.pageY };
                pendingTouch.current = true;
                holdTimer.current = setTimeout(() => {
                    holdTimer.current = null;
                    if (!pendingTouch.current) return;
                    pendingTouch.current = false;
                    handedOver.current = true;
                    propsRef.current.onLongPress?.();
                }, 550);
                return;
            }
            engaged.current = true;
            apply(trackX(e.nativeEvent));
        },
        onPanResponderMove: (e, g) => {
            if (propsRef.current.disabled || handedOver.current) return;
            if (pendingTouch.current) {
                // Moving more than a few points means it is a drag, not a hold.
                if (Math.hypot(e.nativeEvent.pageX - startXY.current.x, e.nativeEvent.pageY - startXY.current.y) <= 8) return;
                pendingTouch.current = false;
                clearHold();
                engaged.current = true;
            }
            apply(trackX(e.nativeEvent));
        },
        onPanResponderRelease: (e, g) => {
            clearHold();
            if (propsRef.current.disabled) return;
            if (handedOver.current) { handedOver.current = false; engaged.current = false; pendingTouch.current = false; return; }
            if (pendingTouch.current) { pendingTouch.current = false; apply(trackX(e.nativeEvent)); engaged.current = true; }   // a tap
            if (engaged.current) propsRef.current.onSlidingComplete?.(valRef.current);
            engaged.current = false;
        },
        onPanResponderTerminate: () => {
            clearHold();
            pendingTouch.current = false;
            if (handedOver.current) { handedOver.current = false; engaged.current = false; return; }
            // Taken over by the page's scrolling: keep what the slider already had.
            if (engaged.current) propsRef.current.onSlidingComplete?.(valRef.current);
            engaged.current = false;
        },
    })).current;

    const pct = Math.max(0, Math.min(1,
        (value - minimumValue) / ((maximumValue - minimumValue) || 1)
    ));

    return (
        <View
            ref={containerRef}
            style={[styles.container, style, disabled && { opacity: 0.4 }]}
            onLayout={measure}
            onTouchStart={onTouchStart}
            onTouchMove={onTouchMove}
            onTouchEnd={onTouchEnd}
            onTouchCancel={onTouchCancel}
            {...pan.panHandlers}
        >
            <View style={[styles.track, { backgroundColor: maximumTrackTintColor }]}>
                <View style={[styles.fill, { width: `${pct * 100}%`, backgroundColor: minimumTrackTintColor }]} />
            </View>
            <View style={[styles.thumb, {
                left: `${pct * 100}%`,
                marginLeft: -14,
                backgroundColor: thumbTintColor,
            }]} />
        </View>
    );
}

const styles = StyleSheet.create({
    container: { height: 52, justifyContent: 'center', position: 'relative' },
    track: { height: 4, borderRadius: 2, overflow: 'hidden' },
    fill: { height: '100%', borderRadius: 2 },
    thumb: { position: 'absolute', width: 28, height: 28, borderRadius: 14, top: '50%', marginTop: -14, borderWidth: 1.5, borderColor: 'rgba(0,0,0,0.18)' },
});
