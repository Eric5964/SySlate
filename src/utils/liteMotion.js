// Set while iOS Low Power Mode or Performance Mode is on (see AppInner in App.js). The screen transitions read it when a
// screen opens: the stock iOS modal slide (rounded corners animated on the whole screen, the screen below scaled
// back) and the playlist's shadow and dimming layers are costly for the phone to draw every frame, which shows as
// stutter in Low Power Mode. With this on, the screens use plain slides instead.
export const liteMotion = { on: false };
