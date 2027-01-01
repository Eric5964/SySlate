import React from 'react';
import { Alert, ScrollView, Share, StyleSheet, Text, TouchableOpacity } from 'react-native';
import { flushDebugLog, getDebugLogLines, logDebug } from './utils/debugLog';
import { compactEntries, entryText } from './utils/debugLogFormat';

export default class ErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = { error: null, info: null };
    }

    static getDerivedStateFromError(error) {
        return { error };
    }

    componentDidCatch(error, info) {
        try {
            const detail = error?.stack ?? error?.message ?? String(error);
            logDebug(`[CRASH] Render error: ${detail}\n${info?.componentStack ?? 'No component stack'}`);
            flushDebugLog();
        } catch { /* logging must never throw */ }
        this.setState({ info });
    }

    shareLog() {
        let entries = [];
        try { entries = compactEntries(getDebugLogLines()); } catch { /* fall through to Alert */ }
        if (!entries.length) {
            Alert.alert('No log available', 'The debug log is empty.');
            return;
        }
        const tail = entries.length > 700 ? entries.slice(-700) : entries;
        const head = `SySlate render error log | ${tail.length} entries`;
        Promise.resolve(Share.share({ message: `${head}\n${tail.map(entryText).join('\n')}` })).catch(() => { });
    }

    render() {
        if (this.state.error) {
            return (
                <ScrollView style={styles.container} contentContainerStyle={{ padding: 20, paddingTop: 60 }}>
                    <Text style={styles.title}>Render Error</Text>
                    <Text style={styles.text}>{String(this.state.error?.message ?? this.state.error)}</Text>
                    <Text style={styles.title}>Component Stack</Text>
                    <Text style={styles.text}>{this.state.info?.componentStack ?? 'No stack available'}</Text>
                    <Text style={styles.hint}>This error was added to the Debug Log and saved for the next launch.</Text>
                    <TouchableOpacity accessibilityRole="button" style={styles.share} onPress={() => this.shareLog()}>
                        <Text style={styles.shareText}>Share Debug Log</Text>
                    </TouchableOpacity>
                </ScrollView>
            );
        }
        return this.props.children;
    }
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: '#0a0a0a' },
    title: { color: '#7c3aed', fontSize: 16, fontWeight: '700', marginTop: 20, marginBottom: 8 },
    text: { color: '#e5e5e5', fontSize: 12 },
    hint: { color: '#9aa0a6', fontSize: 12, marginTop: 20, lineHeight: 18 },
    share: { marginTop: 16, alignSelf: 'flex-start', backgroundColor: '#3B82F6', borderRadius: 12, paddingVertical: 12, paddingHorizontal: 18 },
    shareText: { color: '#fff', fontSize: 15, fontWeight: '700' },
});
