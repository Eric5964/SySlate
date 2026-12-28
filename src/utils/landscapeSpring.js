// Portrait's stock iOS modal slide spring (React Navigation's TransitionIOSSpec).
// The sideways Player crosses the screen's short side (P_W) instead of its tall
// side (P_H), so to feel the same speed in points per second the spring runs k
// times faster, where k = P_W / P_H: angular frequency scales by 1/k, so
// stiffness scales by 1/k^2 and damping (keeping the same damping ratio) by 1/k.
// Mass and the rest thresholds stay the portrait values.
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
    return {
        ...PORTRAIT_SPRING,
        stiffness: PORTRAIT_SPRING.stiffness / (k * k),
        damping: PORTRAIT_SPRING.damping / k,
    };
};

export const sidewaysTransitionSpec = (width, height) => {
    const config = sidewaysSpringConfig(width, height);
    return {
        open: { animation: 'spring', config },
        close: { animation: 'spring', config },
    };
};
