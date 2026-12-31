// Both catalog views expose the same functions, even when evidence is missing.
export function workloadFilter(scope) {
  const names = {
    chat:'Chat', embedding:'Embeddings', reranking:'Reranking', vision:'Vision',
    image:'Image generation', transcription:'Transcription', tts:'Text to speech', classification:'Classification',
  };
  return `<label>Function<select data-function aria-label="${scope} function">
    <option value="">All functions</option>${Object.entries(names).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}
  </select></label>`;
}

export const matchesFunction = (item, kind) => !kind || item.workloads?.includes(kind);
