// Strips known harmless LIEF ELF `.note*` section-name warnings emitted by postject on Linux.
// All other lines, including any other warning or error, pass through byte-for-byte in order.

const LIEF_NOTE_WARNING = /^warning: Can't find string offset for section name '\.note[^']*'\r?$/;

/**
 * @param {string} text
 * @returns {{ kept: string, dropped: number }}
 */
export function filterLiefNoise(text) {
  if (text.length === 0) {
    return { kept: '', dropped: 0 };
  }
  // Each line keeps its own terminator, so dropping a line never changes how the lines around it end.
  const lines = text.split(/(?<=\n)/);
  let kept = '';
  let dropped = 0;
  for (const line of lines) {
    if (LIEF_NOTE_WARNING.test(line.endsWith('\n') ? line.slice(0, -1) : line)) {
      dropped += 1;
    } else {
      kept += line;
    }
  }
  return { kept, dropped };
}
