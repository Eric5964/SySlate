import { useMemo } from 'react';
import { usePreferences } from '../context/PreferencesContext';

// One setting for every "how rounded is this thing" decision. `default`
// deliberately has NO table: callers pass their own current radius as the
// fallback, so choosing Default leaves the app looking exactly as it did
// before this setting existed (song rows 12, pills 14, chips 20, search 10,
// the round Play/Shuffle pills 24, square Settings groups 0, and so on).
//
// Sharp is a small, consistent corner (chips get 4 so they stay distinct from
// their row). Round turns buttons/chips/search boxes into capsules and gives
// rows/cards/groups a much softer corner. The fallback is always used for any
// kind a future style does not list.
export const CORNER_RADII = {
    sharp: { row: 6, card: 8, button: 6, chip: 4, search: 6, group: 8, mini: 8, sheet: 12, tile: 8, input: 6, swatch: 8, bar: 4 },
    default: null,
    round: { row: 28, card: 24, button: 999, chip: 999, search: 999, group: 24, mini: 24, sheet: 24, tile: 24, input: 999, swatch: 999, bar: 12 },
};

export function cornerRadius(style, kind, fallback) {
    const table = CORNER_RADII[style];
    if (!table) return fallback;
    const v = table[kind];
    return v != null ? v : fallback;
}

// Returns (kind, fallback) => radius. Stable per chosen style, so it is safe
// in a useMemo dependency list.
export function useCorners() {
    const { corners } = usePreferences();
    return useMemo(() => (kind, fallback) => cornerRadius(corners, kind, fallback), [corners]);
}
