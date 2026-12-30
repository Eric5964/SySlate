// React Native's TouchableOpacity with the app's haptics: a light tap on press, a stronger one on a long press.
// `haptics` picks another kind from utils/haptics, or false for none.
import React, { forwardRef } from 'react';
import { TouchableOpacity as Base } from 'react-native';
import { haptic } from '../utils/haptics';

export const TouchableOpacity = forwardRef(({ haptics = 'tap', onPress, onLongPress, ...rest }, ref) => (
    <Base
        ref={ref}
        {...rest}
        onPress={onPress ? (e) => { if (haptics) haptic[haptics](); onPress(e); } : undefined}
        onLongPress={onLongPress ? (e) => { if (haptics) haptic.hold(); onLongPress(e); } : undefined}
    />
));
