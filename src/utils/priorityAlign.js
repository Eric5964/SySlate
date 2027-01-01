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
