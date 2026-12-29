// Portrait's stock iOS modal slide spring (React Navigation's TransitionIOSSpec).
// The sideways Player crosses the screen's short side (P_W) instead of its tall
// side (P_H). Matching speed in points per second made it too snappy (time
// scaled by k = P_W / P_H, about 0.46); it instead takes sqrt(k) of the
// portrait time. With s = sqrt(k): angular frequency scales by 1/s, so
// stiffness scales by 1/s^2 (1/k) and damping (keeping the same damping ratio)
// by 1/s. Mass and the rest thresholds stay the portrait values.
export const PORTRAIT_SPRING = {
    stiffness: 1000,
    damping: 500,
    mass: 3,
    overshootClamping: true,
    restDisplacementThreshold: 10,
    restSpeedThreshold: 10,
};

export const sidewaysSpringConfig = (width, height) => {
    const k = width > 0 && height > 0 ? width / height : 1;
    const s = Math.sqrt(k);
    return {
        ...PORTRAIT_SPRING,
        stiffness: PORTRAIT_SPRING.stiffness / (s * s),
        damping: PORTRAIT_SPRING.damping / s,
    };
};

export const sidewaysTransitionSpec = (width, height) => {
    const config = sidewaysSpringConfig(width, height);
    return {
        open: { animation: 'spring', config },
        close: { animation: 'spring', config },
    };
};
