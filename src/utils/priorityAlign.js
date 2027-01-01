// Which entries of the Priority list really sit in the slots right after the current song, in order. An entry that
// does not (already played, removed some other way) is left out, so the list's length matches the queue again.
export function alignPriority(priority, queue, currentIndex) {
    const kept = [];
    let pos = currentIndex + 1;
    for (const id of priority) {
        if (queue[pos]?.id === id) {
            kept.push(id);
            pos += 1;
        }
    }
    return kept;
}

// How many leading Priority entries a forward track change used up. Fast skips can drop track-change events, so the
// index jump can cover several slots and can land past the whole Priority block in Up Next.
export function priorityUsedUp(priority, prevIndex, currentIndex, trackId) {
    if (!priority.length) return 0;
    if (prevIndex != null && currentIndex != null && currentIndex > prevIndex) {
        const step = currentIndex - prevIndex;
        if (step >= priority.length) return priority.length;
        if (priority[step - 1] === trackId) return step;
    }
    return priority[0] === trackId ? 1 : 0;
}
