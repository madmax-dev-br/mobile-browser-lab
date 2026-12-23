// Input coalescing of the binary engine's event queue (bridge.mjs): pure, so it is tested on its own (lab-ui/tests/input-coalesce.test.mjs).
// Takes the next event off `queue` (createBridge's queue, changed in place), coalescing a run of input at its head: a pointer move at the head is delivered as the LAST
// move of the same touch that follows it with nothing but frame requests (and further moves of that touch) in between; wheel events at the head are added up into one (the positions of the
// last). The frame requests inside the run asked for a frame after each input of it: the merged input is answered by ONE frame, the request that follows the run when there is one (a
// UIKit-lifecycle app's input is always followed by one), else a new request (timeMs from `frameTime()`), never both (two requests in a row made the guest present the same frame twice).
// Returns { event, dropped (inputs merged away), frames (frame requests merged) }, or undefined for an empty queue.
export function takeCoalesced(queue, frameTime) {
  const head = queue[0]; if (!head) return undefined;
  const sameRun = head.kind === 'pointer' && head.phase === 'move' ? (q) => q.kind === 'pointer' && q.phase === 'move' && (q.id ?? 0) === (head.id ?? 0) : head.kind === 'wheel' ? (q) => q.kind === 'wheel' : null;
  if (!sameRun) return { event: queue.shift(), dropped: 0, frames: 0 };
  let last = 0;
  for (let i = 1; i < queue.length; i++) { const q = queue[i]; if (q.kind === 'frame') continue; else if (sameRun(q)) last = i; else break; }
  if (last === 0) return { event: queue.shift(), dropped: 0, frames: 0 };
  let dropped = 0, frames = 0, out = queue[last];
  if (head.kind === 'wheel') { let dx = 0, dy = 0; for (let i = 0; i <= last; i++) if (queue[i].kind === 'wheel') { dx += queue[i].dx; dy += queue[i].dy; } out = { ...queue[last], dx, dy }; }
  for (let i = 0; i < last; i++) { if (queue[i].kind === 'frame') frames++; else dropped++; }
  queue.splice(0, last + 1); if (frames && queue[0]?.kind !== 'frame') queue.unshift({ kind: 'frame', timeMs: frameTime() });
  return { event: out, dropped, frames };
}

// A touch's next phase waits for the frame its last one asked for (bridge.mjs pullEvent; ?engine-query=phaseframe=0: off): true when the guest asks for a frame now
// (`nextUpdate` under a millisecond) after a pointer event was delivered and no frame since (`touchSinceFrame`), and the head of the queue is a pointer down, up or
// cancel. Then that frame is begun before the phase is delivered, so a press is drawn before its release is handled, as on a device that handles each touch within
// its frame. Without it the order depended on the Worker's message loop: a down and an up the page sent in one task were both queued before the guest's next poll
// about half the time, the up was handled before the down's frame, and the first visible change was the frame after the up's action (a navigation push or pop's
// first frame, 130-250 ms of guest work later) instead of the pressed state. Moves and other events are delivered as before (moves are coalesced).
export function frameBeforePhase(head, nextUpdate, touchSinceFrame) {
  return !!touchSinceFrame && nextUpdate >= 0 && nextUpdate * 1000 < 1 && head?.kind === 'pointer' && head.phase !== 'move';
}
