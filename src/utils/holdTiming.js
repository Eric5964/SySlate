// How long a finger has to rest before something lifts or a drag can start.
// One value for every such hold (queue, playlists, playlist cover), in and out
// of edit mode. Not for entering edit mode from empty space, or for the Custom
// EQ hold-to-adjust, which are different gestures with their own timings.
export const DRAG_HOLD_MS = 250;
