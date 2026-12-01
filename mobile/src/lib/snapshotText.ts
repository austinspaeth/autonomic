/**
 * Building a backup snapshot's text without re-serializing every waveform.
 * Pure + tested; `serializeStateSliced` in src/store/store.ts is the shell.
 *
 * A waveform is already stored as JSON text. The export path parses each one
 * into objects and then stringifies the whole journal with all of them inside
 * it: one long, unbroken block that grows with every reading ever taken. A
 * snapshot instead writes each blob's stored text straight into the output, so
 * the only stringify left is the journal itself (which every save already
 * pays for) and the rest can be done a few blobs at a time.
 *
 * The output is the SAME document `serializeState` produces: a journal object
 * with a top-level `waveforms` map keyed by entry id.
 */

/**
 * One `"id":<blob>` member, or null for a blob that is not a JSON object.
 *
 * Each blob is still PARSED, and the result thrown away. A snapshot is the
 * recovery path of last resort, and one malformed blob spliced into it would
 * make the whole file unreadable; a parse is the only real test, and it costs
 * well under half of what parsing and re-writing did.
 */
export function waveformMember(id: string, raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  } catch {
    return null;
  }
  return `${JSON.stringify(id)}:${raw}`;
}

/** Splice the members into the journal's own JSON text as `waveforms`. */
export function assembleSnapshot(journalJson: string, members: string[]): string {
  if (!members.length) return journalJson;
  const body = journalJson.trimEnd();
  if (!body.startsWith('{') || !body.endsWith('}')) throw new Error('journal text is not an object');
  const inner = body.slice(1, -1).trim();
  return `{${inner}${inner ? ',' : ''}"waveforms":{${members.join(',')}}}`;
}
