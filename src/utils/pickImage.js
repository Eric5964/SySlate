import * as ImagePicker from 'expo-image-picker';
import { Alert } from 'react-native';

// Opens the photo picker immediately. Asking for library permission first is
// what made the picker slow to appear (the permission call is a real native
// round-trip and was paid on every pick, even when access had long been
// granted). iOS only needs a decision the first time, and its picker can open
// without a permission prompt, so try it first and ask only if it refuses.
//
// Returns the same shape as ImagePicker.launchImageLibraryAsync (so callers
// can keep checking result.canceled / result.assets), and { canceled: true }
// when access is denied or the picker could not open at all.
export async function pickImage(message, options = {}) {
    try {
        const result = await ImagePicker.launchImageLibraryAsync(options);
        if (result) return result;
    } catch {
        // Denied access, or the picker failed to open: ask and retry once.
    }
    let granted = false;
    try {
        const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
        granted = !!perm?.granted;
    } catch { }
    if (!granted) {
        Alert.alert('Permission needed', message || 'Allow Photos access in Settings to pick a picture.');
        return { canceled: true };
    }
    try {
        const retry = await ImagePicker.launchImageLibraryAsync(options);
        if (retry) return retry;
    } catch { }
    Alert.alert('Photos unavailable', 'The photo picker could not open. Try again, or allow Photos access in Settings.');
    return { canceled: true };
}
