import React, { useMemo, useState } from 'react';
import { View, Text } from 'react-native';
import { splitArtists, joinArtists, fitArtists } from '../utils/artists';

// One-line artist text that shows as many WHOLE artist names as fit the space it has, then " ...".
// A hidden copy of the full list is laid out at the same width; if it needs a second line, the names that fit
// on the first one are kept. Re-measures by itself when the width changes (rotation, tablet, split view).
export default function ArtistText({ artist, separators, joinId, style }) {
    const parts = useMemo(() => splitArtists(artist, separators), [artist, separators]);
    const full = joinArtists(parts, joinId);
    const [m, setM] = useState(null);
    if (parts.length < 2) return <Text style={style} numberOfLines={1}>{parts.length ? full : (artist || '')}</Text>;
    const onTextLayout = (e) => {
        const lines = e.nativeEvent.lines || [];
        const next = lines.length < 2 ? full : fitArtists(parts, joinId, lines[0].text);
        setM(prev => (prev && prev.full === full && prev.text === next) ? prev : { full, text: next });
    };
    const shown = m && m.full === full ? m.text : full;
    return (
        <View style={{ alignSelf: 'stretch' }}>
            <Text style={style} numberOfLines={1}>{shown}</Text>
            <Text
                style={[style, { position: 'absolute', left: 0, right: 0, top: 0, opacity: 0 }]}
                onTextLayout={onTextLayout}
                pointerEvents="none"
                accessible={false}
                importantForAccessibility="no-hide-descendants"
            >{full}</Text>
        </View>
    );
}
