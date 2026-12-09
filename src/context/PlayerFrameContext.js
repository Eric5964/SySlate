import { createContext, useContext } from 'react';

// The Player's drawing frame. Portrait is the normal full-window frame; when
// the phone is held sideways the Player keeps the app portrait and draws its
// own content rotated inside a frame whose logical width/height are swapped.
//
// Everything inside the Player (layout, sheets, popups) reads its sizes and
// safe-area insets from here instead of from useWindowDimensions /
// useSafeAreaInsets, so the same layout code works for both frames.
export const PlayerFrameContext = createContext(null);

export function usePlayerFrame() {
    return useContext(PlayerFrameContext);
}
