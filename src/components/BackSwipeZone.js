import React, { useEffect, useRef } from 'react';
import { View, Dimensions, Animated } from 'react-native';
import { PanGestureHandler, State } from 'react-native-gesture-handler';
import { BACK_COMMIT_FRACTION, BACK_FLICK_VELOCITY, BACK_FLICK_MIN_DRAG, BACK_PROJECTION_SEC, BACK_PROJECTION_FRACTION, EDGE_SWIPE_WIDTH } from '../utils/layout';

// An empty stretch of a screen where a swipe to the right goes back, in addition to the normal swipe from the
// screen's left edge. Only a mostly horizontal drag to the right counts, so scrolling and taps are untouched, and a
// swipe that starts inside the edge strip is left to the edge gesture (otherwise both would fire and go back twice).
//
// All zones of a screen share ONE Animated value (`dragX`), so the state that decides what happens to it is shared
// too (module level): who is dragging right now, whether the screen is already on its way out, and a watchdog that
// puts the screen back at rest whatever happened to the gesture. A quick second swipe right after a first one used to
// meet the first one's leftovers (a spring still running, a flag never cleared) and leave the screen parked.
const shared = { active: 0, committing: false, settleTimer: null, gen: 0 };

export default function BackSwipeZone({ onBack, style, children, navigation, dragX, ...rest }) {
    const backRef = useRef(onBack);
    backRef.current = onBack;
    const stackGestureStarted = useRef(false);
    const mineActive = useRef(false);
    useEffect(() => {
        if (!navigation) return undefined;
        const a = navigation.addListener('gestureStart', () => { stackGestureStarted.current = true; });
        const b = navigation.addListener('gestureCancel', () => { stackGestureStarted.current = false; });
        return () => { a(); b(); };
    }, [navigation]);
    const width = Dimensions.get('window').width;

    // The finger's start is computed from the event itself (not remembered from a BEGAN that may have been missed).
    const startOf = (e) => e.absoluteX - e.translationX;
    const follow = useRef(dragX ? ({ nativeEvent: e }) => {
        if (shared.committing || !mineActive.current) return;
        if (startOf(e) < EDGE_SWIPE_WIDTH || stackGestureStarted.current) return;
        dragX.setValue(Math.max(0, e.translationX));
    } : undefined).current;

    const clearSettle = () => { if (shared.settleTimer) { clearTimeout(shared.settleTimer); shared.settleTimer = null; } };
    // Spring back, then, once nothing is dragging, make sure the value really is 0 (a spring cut short or a value
    // written by a late event can never leave the screen displaced).
    const reset = () => {
        if (!dragX || shared.committing) return;
        const gen = ++shared.gen;
        Animated.spring(dragX, { toValue: 0, useNativeDriver: true, friction: 9, tension: 90 }).start();
        clearSettle();
        shared.settleTimer = setTimeout(() => {
            shared.settleTimer = null;
            if (gen === shared.gen && shared.active === 0 && !shared.committing) { dragX.stopAnimation(); dragX.setValue(0); }
        }, 650);
    };
    const finish = () => { if (mineActive.current) { mineActive.current = false; shared.active = Math.max(0, shared.active - 1); } };

    const handlerRef = useRef(({ nativeEvent: e }) => {
        if (e.state === State.BEGAN) {
            if (shared.committing) return;
            if (!mineActive.current) { mineActive.current = true; shared.active++; }
            stackGestureStarted.current = false;
            clearSettle();
            shared.gen++;
            // A spring left running by the previous swipe is native-driven; stop it and start this drag from rest.
            if (dragX) { dragX.stopAnimation(); dragX.setValue(0); }
            return;
        }
        if (e.state === State.CANCELLED || e.state === State.FAILED) {
            stackGestureStarted.current = false;
            const wasMine = mineActive.current;
            finish();
            if (wasMine && !(startOf(e) < EDGE_SWIPE_WIDTH)) reset();
            return;
        }
        if (e.state !== State.END) return;
        const stackOwned = stackGestureStarted.current;
        stackGestureStarted.current = false;
        const wasMine = mineActive.current;
        finish();
        if (!wasMine || shared.committing || stackOwned) return;
        if (startOf(e) < EDGE_SWIPE_WIDTH) return;
        // Closes on: a drag past a third of the screen, OR a flick (a real speed with a small drag behind it), OR the
        // place the finger was heading (drag + a short stretch of its speed) passing 45% of the screen.
        const tx = e.translationX;
        const goes = tx > width * BACK_COMMIT_FRACTION ||
            (e.velocityX > BACK_FLICK_VELOCITY && tx > BACK_FLICK_MIN_DRAG) ||
            tx + Math.max(0, e.velocityX) * BACK_PROJECTION_SEC > width * BACK_PROJECTION_FRACTION;
        if (goes && Math.abs(e.translationY) < tx * 1.5 && backRef.current) {
            if (dragX) {
                shared.committing = true;
                clearSettle();
                let done = false;
                const go = () => {
                    if (done) return;
                    done = true;
                    try { navigation?.setOptions({ animationEnabled: false }); } catch { }   // it has already slid off
                    backRef.current();
                    // The screen is gone; the next one starts from rest.
                    setTimeout(() => { shared.committing = false; }, 400);
                };
                Animated.timing(dragX, { toValue: width, duration: 160, useNativeDriver: true }).start(go);
                setTimeout(go, 450);   // the animation's callback can be lost if the app is busy: never stay half way out
            } else backRef.current();
        } else reset();
    }).current;
    return (
        <PanGestureHandler activeOffsetX={[-9999, 10]} failOffsetY={[-24, 24]} onGestureEvent={follow} onHandlerStateChange={handlerRef}>
            <View style={style} collapsable={false} {...rest}>{children}</View>
        </PanGestureHandler>
    );
}
