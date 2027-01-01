import { icon } from './icons.js';

const device = `<svg viewBox="0 0 202 156" aria-hidden="true" class="device">
<defs>
<linearGradient id="grove-top" x1="0" x2=".95" y1="0" y2=".6"><stop stop-color="#898e8f"/><stop offset=".46" stop-color="#5a6062"/><stop offset="1" stop-color="#41474b"/></linearGradient>
<linearGradient id="grove-right" x2=".78" y2=".15"><stop stop-color="#303537"/><stop offset="1" stop-color="#14191c"/></linearGradient>
<linearGradient id="grove-front" x2=".2" y2="1"><stop stop-color="#555b60"/><stop offset=".55" stop-color="#3d4347"/><stop offset="1" stop-color="#282e32"/></linearGradient>
<linearGradient id="grove-bay" x2="1" y2=".2"><stop stop-color="#262b2c"/><stop offset=".75" stop-color="#3c4246"/><stop offset="1" stop-color="#252a2d"/></linearGradient>
<filter id="grove-shadow" x="-35%" y="-70%" width="180%" height="250%"><feGaussianBlur stdDeviation="5"/></filter>
<pattern id="grove-grid" width="4" height="4" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.25" fill="#060b0e"/></pattern>
<g id="grove-drive"><rect x=".5" y=".5" width="20" height="67" rx="2.8" fill="#131819" stroke="#70787b" stroke-width=".6"/><rect x="2.6" y="2.7" width="15.6" height="61" rx="2" fill="url(#grove-bay)" stroke="#0a0d0e"/><rect x="5" y="5" width="10" height="1" rx=".45" fill="#707779"/><rect x="5" y="45" width="11" height="5" rx="1.6" fill="#14171b"/><rect x="5" y="52" width="11" height="8" rx="1.4" fill="#505759"/><path d="M7 56H14" stroke="#2c3032" stroke-width="1.4"/><rect x="7" y="11" width="6" height="2.2" fill="#91e4aa" rx="1"/></g>
</defs>
<path d="M12 114L118 145 194 117 85 91Z" fill="#262b26" opacity=".27" filter="url(#grove-shadow)"/>
<path d="M18 106L18 118 32 122 42 119V106 M99 128V139L115 143 126 139V123 M162 108V121L176 117V106" fill="#181d1e"/>
<path d="M13 34Q13 30 18 29L75 9Q80 7 87 9L184 29Q190 30 190 36L190 111Q190 115 185 117L127 140Q122 142 116 140L18 116Q13 115 13 109Z" fill="#181d1e"/>
<path d="M14 34Q14 31 19 30L76 10Q81 8 86 10L184 30Q189 31 188 34L123 57Z" fill="url(#grove-top)"/>
<path d="M122 57L188 33V110Q188 114 185 115L124 139Z" fill="url(#grove-right)"/>
<path d="M14 34L123 57V139L18 115Q14 114 14 109Z" fill="url(#grove-front)"/>
<path d="M14 34L123 57L188 33" stroke="#a8adaf" stroke-width="1.4" fill="none"/>
<g transform="matrix(1 .218 0 1 19 42)"><use href="#grove-drive"/><use href="#grove-drive" x="21"/><use href="#grove-drive" x="42"/><use href="#grove-drive" x="63"/>
<rect x="87" width="13.8" height="67" rx="2" fill="#202528"/><path d="M90 10q0-5 7-5 0 8-7 7z" fill="#ffdb45"/>
<g fill="#a5ef9e"><rect x="92" y="22" width="4" height="2" rx="1"/><rect x="92" y="27" width="4" height="2" rx="1"/></g>
<rect x="92" y="32" width="4" height="2" rx="1" fill="#ffda40"/>
<circle cx="94" cy="55" r="4" fill="#121517" stroke="#71797b"/><circle cx="94" cy="55" r="1.8" fill="#ffda40"/></g>
<g transform="matrix(1 -.38 0 1 134 67)"><rect width="44" height="46" rx="3" fill="url(#grove-grid)"/><path d="M0 55H44" stroke="#4a5050"/></g>
<path d="M95 27c4-5 13-6 18-3-2 6-14 8-18 3z" fill="#383f42" opacity=".8"/>
</svg>`;

// The volume and the members live in different grid columns. Draw in the
// map's coordinate space so the member list cannot clip the connections.
export function connectVolume(map) {
  const links = map.querySelector('.volume-links');
  const source = map.querySelector('.device, .ic');
  const list = map.querySelector('.volume-members');
  const members = [...list.querySelectorAll('[data-linked]')];
  if (!members.length) return;
  const draw = () => {
    if (!map.isConnected) { observer.disconnect(); return; }
    const rect = map.getBoundingClientRect();
    const image = source.getBoundingClientRect();
    const clip = list.getBoundingClientRect();
    // The side panel ends at x=190 in the NAS illustration's 202-unit viewBox.
    const x = image.left - rect.left + image.width * (source.matches('.device') ? 190/202 : 20/24);
    const y = image.top - rect.top + image.height / 2;
    const paths = members.map(button => {
      const box = button.getBoundingClientRect();
      const center = box.top + box.height / 2;
      if (center < clip.top || center > clip.bottom) return '';
      const end = box.left - rect.left, row = center - rect.top, mid = (x + end) / 2;
      return `<path d="M${x} ${y} C${mid} ${y} ${mid} ${row} ${end} ${row}"/><circle cx="${end}" cy="${row}" r="3"/>`;
    }).join('');
    links.innerHTML = paths ? paths + `<circle cx="${x}" cy="${y}" r="4"/>` : '';
  };
  const observer = new ResizeObserver(draw);
  for (const element of [map, source, list, ...list.children]) observer.observe(element);
  list.addEventListener('scroll', draw, { passive:true });
}

// Callers supply escaped text and the node controls for their own navigation.
export function volumeMap(nas, title, detail, members) {
  return `<div class="resource-map">
    <div>${nas ? device : icon('disk')}<strong>${title}</strong><small>${detail}</small></div>
    <div class="volume-members">${members}</div>
    <svg class="volume-links" aria-hidden="true"></svg></div>`;
}
