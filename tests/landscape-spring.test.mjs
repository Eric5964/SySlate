import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/landscapeSpring.js', import.meta.url), 'utf8');
const appSrc = readFileSync(new URL('../src/App.js', import.meta.url), 'utf8');
const playerSrc = readFileSync(new URL('../src/screens/PlayerScreen.js', import.meta.url), 'utf8');
const { PORTRAIT_SPRING, sidewaysSpringConfig, sidewaysTransitionSpec } =
    await import(`data:text/javascript,${encodeURIComponent(src)}`);

test('the sideways spring matches portrait speed in points per second', () => {
    const W = 393, H = 852;   // portrait short and long sides
    const k = W / H;
    const out = sidewaysSpringConfig(W, H);
    assert.equal(out.mass, PORTRAIT_SPRING.mass);
    assert.equal(out.overshootClamping, PORTRAIT_SPRING.overshootClamping);
    assert.equal(out.restDisplacementThreshold, PORTRAIT_SPRING.restDisplacementThreshold);
    assert.equal(out.restSpeedThreshold, PORTRAIT_SPRING.restSpeedThreshold);
    assert.ok(Math.abs(out.stiffness - PORTRAIT_SPRING.stiffness / (k * k)) < 1e-9);
    assert.ok(Math.abs(out.damping - PORTRAIT_SPRING.damping / k) < 1e-9);
    // Same damping ratio, angular frequency scaled by 1/k (period scaled by k).
    const zeta = (c, st) => c / (2 * Math.sqrt(st * PORTRAIT_SPRING.mass));
    assert.ok(Math.abs(zeta(out.damping, out.stiffness) - zeta(PORTRAIT_SPRING.damping, PORTRAIT_SPRING.stiffness)) < 1e-9);
    const omegaRatio = Math.sqrt(out.stiffness / PORTRAIT_SPRING.stiffness);
    assert.ok(Math.abs(omegaRatio - 1 / k) < 1e-9);
});

test('both the navigator and the swipe dismiss use the same sideways spring', () => {
    const spec = sidewaysTransitionSpec(390, 844);
    assert.equal(spec.open.animation, 'spring');
    assert.equal(spec.close.animation, 'spring');
    assert.deepEqual(spec.open.config, sidewaysSpringConfig(390, 844));
    assert.ok(appSrc.includes('sidewaysTransitionSpec('));
    assert.ok(appSrc.includes('transitionSpec: playerLandscapeSpec'));
    assert.ok(playerSrc.includes('sidewaysSpringConfig(P_W, P_H)'));
    assert.ok(playerSrc.includes('sidewaysTransitionSpec(P_W, P_H)'));
    assert.ok(playerSrc.includes('...landscapeSpring, velocity: landscapeVelocity(speed)'));
    assert.ok(!playerSrc.includes('Animated.timing(landscapeDismiss'));
    assert.ok(!appSrc.includes("animation: 'timing', config: { duration: 520"));
});
