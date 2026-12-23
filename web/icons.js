// Line icons on a 24 px grid. The words they stand for are always in the page too, as a tooltip and for screen readers.
const paths = {
  cpu: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"/>',
  gpu: '<rect x="3" y="6" width="18" height="11" rx="2"/><circle cx="8.5" cy="11.5" r="2.5"/><circle cx="15.5" cy="11.5" r="2.5"/><path d="M6 17v3M10 17v3"/>',
  npu: '<circle cx="5" cy="7" r="2"/><circle cx="5" cy="17" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="7" r="2"/><circle cx="19" cy="17" r="2"/><path d="M6.7 8.2l3.6 2.6M6.7 15.8l3.6-2.6M13.7 10.8l3.6-2.6M13.7 13.2l3.6 2.6"/>',
  gpuMem: '<path d="M12 3l9 4.5-9 4.5-9-4.5zM3 12l9 4.5 9-4.5M3 16.5L12 21l9-4.5"/>',
  ram: '<rect x="2.5" y="7" width="19" height="9" rx="1.5"/><path d="M7 10v3M12 10v3M17 10v3M6 16v3M10 16v3M14 16v3M18 16v3"/>',
  disk: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  read: '<path d="M4 5h6a2 2 0 0 1 2 2v13a2 2 0 0 0-2-2H4zM20 5h-6a2 2 0 0 0-2 2v13a2 2 0 0 1 2-2h6z"/>',
  tps: '<path d="M4 20l1-4L16 5l3 3L8 19zM13.5 7.5l3 3"/>',
  speed: '<path d="M4 17a8.5 8.5 0 1 1 16 0M12 15l4-5"/><circle cx="12" cy="15" r="1.5"/>',
  requests: '<path d="M4 6h10M4 12h16M4 18h7"/><circle cx="18" cy="6" r="1.5"/>',
  system: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M9 20h6M12 16v4"/>',
  lemonade: '<path d="M6 8h12l-1.5 13h-9zM7 13h10M12 8l2-5h3"/>',
  engine: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="6.5"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  'bare-metal': '<rect x="6" y="3" width="12" height="18" rx="2"/><path d="M9 7h6M9 10h6"/><circle cx="12" cy="16.5" r="1"/>',
  vm: '<path d="M8 8V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-3"/><rect x="3" y="8" width="13" height="12" rx="2"/><path d="M3 12h13"/>',
  lxc: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9"/>',
  container: '<rect x="2.5" y="6" width="19" height="12" rx="1.5"/><path d="M7 9v6M10.3 9v6M13.7 9v6M17 9v6"/>',
  unknown: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M10 10a2 2 0 1 1 2.7 1.9c-.5.2-.7.6-.7 1.1M12 16.2v.1"/>',
  production: '<path d="M12 3l8 3v5c0 5-3.4 8.4-8 10-4.6-1.6-8-5-8-10V6zM8.5 12l2.5 2.5 4.5-5"/>',
  embedding: '<path d="M4 4v16h16"/><circle cx="9" cy="14" r="1"/><circle cx="12" cy="9" r="1"/><circle cx="16" cy="12" r="1"/><circle cx="17" cy="6" r="1"/>',
  reranking: '<path d="M4 6h16M4 12h11M4 18h6"/>',
  llm: '<path d="M4 5h16v11H11l-4 4v-4H4zM8 9h8M8 12h5"/>',
  transcription: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  tts: '<path d="M4 9h4l5-4v14l-5-4H4zM16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M4 18l5-5 3 3 4-4 5 5"/>',
  model: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12h8"/>',
  pinned: '<path d="M9 3h6l-1 6 3 3v2H7v-2l3-3zM12 14v7"/>',
  unpinned: '<path d="M9 3h6l-1 6 3 3v2H7v-2l3-3zM12 14v7M4 4l16 16"/>',
  alert: '<path d="M12 4l9 16H3zM12 10v4.5M12 17.3v.1"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l3 3"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3L7 7M17 17l1.7 1.7M5.3 18.7L7 17M17 7l1.7-1.7"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
};
/** An icon beside its own words is decoration; one that stands alone takes a `label`. */
export const icon = (name, label) => {
  const svg = `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${paths[name] ?? paths.model}</svg>`;
  return label ? `<span class="il" title="${label}">${svg}<span class="vh">${label}</span></span>` : svg;
};
