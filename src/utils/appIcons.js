// Alternate app icons in Images.xcassets and the colors drawn behind the
// launch stars. `''` is the original icon. `swatch` is the Settings tile.
export const APP_ICONS = [
    { name: '', label: 'Original', swatch: '#382f42', top: '#382F42', bottom: '#18181a' },
    { name: 'AppIcon-pink', label: 'Pink', swatch: '#47213a', top: '#47213a', bottom: '#22101a' },
    { name: 'AppIcon-purple', label: 'Purple', swatch: '#241d47', top: '#241d47', bottom: '#120e22' },
    { name: 'AppIcon-blue', label: 'Blue', swatch: '#1f2d4a', top: '#1f2d4a', bottom: '#0e1626' },
    { name: 'AppIcon-teal', label: 'Teal', swatch: '#163a3f', top: '#163a3f', bottom: '#0a1f22' },
    { name: 'AppIcon-green', label: 'Green', swatch: '#1f4530', top: '#1f4530', bottom: '#0e2016' },
    { name: 'AppIcon-yellow', label: 'Yellow', swatch: '#4a3d10', top: '#4a3d10', bottom: '#241f04' },
    { name: 'AppIcon-orange', label: 'Orange', swatch: '#522a10', top: '#522a10', bottom: '#291404' },
    { name: 'AppIcon-red', label: 'Red', swatch: '#521212', top: '#521212', bottom: '#270707' },
    { name: 'AppIcon-rose', label: 'Crimson', swatch: '#522029', top: '#522029', bottom: '#2a0f14' },
    { name: 'AppIcon-black', label: 'Black', swatch: '#222222', top: '#222222', bottom: '#000000' },
];

export const DEFAULT_APP_ICON = APP_ICONS[0];

export function getAppIconColors(name) {
    const icon = APP_ICONS.find(i => i.name === (name || ''));
    return icon || DEFAULT_APP_ICON;
}
