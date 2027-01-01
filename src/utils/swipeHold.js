// Set while a finger is dragging a screen away, so per-frame JS animation (the visualizer) stands aside and the
// drag gets the time. It runs out by itself, so a missed "end" cannot leave things frozen.
let until = 0;
export const holdForSwipe = () => { until = Date.now() + 2500; };
export const releaseSwipe = () => { until = Date.now() + 250; };   // lets the settle finish first
export const swipeHeld = () => Date.now() < until;
