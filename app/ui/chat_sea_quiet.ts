// The quiet look's art: one small scene per kind of work, 52x25, from the
// same world as the strip (its hull, water, lighthouse and chart), seen from
// closer. It sits inside the strip's element, so the scene, the sky's colours
// and Reduce Motion reach it as they do the strip (chat_sea_quiet.css).
// Every part rests, unmoved, in the pose a still picture should have.

const nails = (xs: number[], y: number) => xs.map((x) => `<circle cx="${x}" cy="${y}" r=".6" fill="#2f2820"/>`).join("");

/** The boat, whole: sailing, waiting, in a squall, and in port. */
const boat = `<g class="vig-boat"><g data-m class="vig-ride"><path d="M24.7 1.5V16" class="vig-mast"/><g class="vig-sails"><path class="vig-sail" d="M24 2V14.8H12.5Q19.5 9.5 24 2z"/><path class="vig-jib" d="M25.6 4V14.8H36Q29.5 10.5 25.6 4z"/></g><g data-m class="vig-flag"><path d="M14.6 16V4.6" class="vig-mast"/><path d="M14.6 4.6q-2.4-1.2-4.4 0t-4.4.1l1 4.6q2-.8 3.8 0t4-.1z" fill="var(--role-attend)"/></g><path d="M7 15.8H37Q41.5 15.4 45 12.6Q43.6 19 39.5 22.5H12.5Q8 20.5 7 15.8z" fill="#a3835a"/><path d="M8 18.6H42.6" stroke="#6f5638" stroke-width=".8"/><path d="M7 15.8H37Q41.5 15.4 45 12.6" stroke="#e0c592" stroke-width="1.2" fill="none"/></g></g>`;

/** A command: over the bow, the anchor comes up. */
const run = `<g class="vig-part vig-run"><path d="M0 11.5H15Q22 11 28 6.5Q26 17 19 25H0z" fill="#a3835a"/><path d="M0 15.4H25.2M0 19.4H22.8" stroke="#6f5638" stroke-width=".8"/>${nails([6, 15], 13.6)}<path d="M0 11.5H15Q22 11 28 6.5" stroke="#e0c592" stroke-width="1.3" fill="none"/><path class="vig-line" d="M0 8 27 4.8Q34 3.6 34 7"/><circle cx="27.4" cy="6.2" r="2" fill="#3d484d" stroke="#d3c6aa"/><g data-m class="vig-anchor"><path class="vig-line" d="M34 7V-14"/><circle class="vig-iron" cx="34" cy="8.4" r="1.6" stroke-width="1.3"/><path class="vig-iron" d="M34 10V19.4M30.6 12h6.8M27.6 15.4q1 4.2 6.4 4.2t6.4-4.2M27.6 15.4l-1.3 2.3M27.6 15.4l2.3 1.3M40.4 15.4l1.3 2.3M40.4 15.4l-2.3 1.3" stroke-width="1.8" stroke-linecap="round"/></g></g>`;

/** An edit: the plane goes over the rail and throws a curl. */
const edit = `<g class="vig-part vig-edit"><path d="M0 15H52V25H0z" fill="#a3835a"/><path d="M0 19.6H52" stroke="#6f5638" stroke-width=".8"/>${nails([7, 26, 45], 17.4)}<g data-m class="vig-rough"><g data-m class="vig-rough-in"><path d="M0 15.2V13l4 .6 3-1.2 4 .9 4-1.3 4 1 3-.8 4 1.2 4-1.4 4 .8 4-.9 4 1.3 4-1 4 .9 2-.6v2.7z" fill="#6a5744"/></g></g><path d="M0 15.2H52" stroke="#e0c592" stroke-width="1.2"/><g data-m class="vig-plane"><path data-m data-o="7.55 7.25" class="vig-curl" d="M9 5.5q-.8-4.4-4.6-3.6t-2.2 3.7 2.9.7-.3-1.9"/><path d="M2 14.6v-3q0-1.8 1.8-1.8h12.4q3 0 4.2 4.8z" fill="#c98d5c" stroke="#5a3d28" stroke-width=".7"/><path d="M4.6 9.8q-.6-3.4 2.4-3.6 1.4 1.6.4 3.6z" fill="#8a5a3a"/><path d="M10.4 14.4 13.2 5.6h1.9L12.6 14.4z" fill="#dfe5e2"/></g></g>`;

/** A new file: boards go onto the ribs, a tap each. */
const BOARDS = [[2, 17.2, 23], [26, 17.2, 24], [2, 11.4, 30], [33, 11.4, 17]];
const write = `<g class="vig-part vig-write"><path d="M1 10.6H51V25H1z" fill="#3a3129"/><g stroke="#8b7355" stroke-width="1.8">${[6, 16, 26, 36, 46].map((x) => `<path d="M${x} 10.6V25"/>`).join("")}</g>${BOARDS.map(([x, y, w], i) => `<g data-m class="vig-board vig-board${i}"><path d="M${x} ${y}h${w}v5.2h-${w}z" fill="${["#8f7049", "#a3835a", "#a3835a", "#997a51"][i]}"/>${nails([x + 3, x + w - 3], y + 2.6)}</g>`).join("")}<g data-m class="vig-mallet"><g data-m class="vig-tap"><path d="M0 0 11-3.4" stroke="#dbbc7f" stroke-width="1.5" stroke-linecap="round"/><path d="M-3.4-1.8 1.4-3.2 3.2 3 -1.6 4.4z" fill="#8f7049" stroke="#5a3d28" stroke-width=".6"/></g></g></g>`;

/** A search: the light sweeps the water, and something glints. */
const search = (id: string) => `<g class="vig-part vig-search"><defs><linearGradient id="${id}-ray" x1="1" x2="0"><stop class="sea-beam-a" offset="0"/><stop class="sea-beam-b" offset=".5"/><stop class="sea-beam-c" offset="1"/></linearGradient></defs><g transform="translate(41 6)"><path data-m class="vig-beam" d="M0-1-40-5.5V13L0 1z" fill="url(#${id}-ray)"/></g><path data-m data-o="13 15.7" class="vig-glint" d="M13 12.4l.9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9z"/><g transform="translate(41 0)"><path d="M-10 25q2-4.6 6-5h8q5 1 7 5z" fill="#5c6a72"/><path d="M-3.2 8.5h6.4L4.6 21h-9.2z" fill="#e3dac2"/><path d="M-3.6 12h7.2l.4 3.3h-8zM-4.3 18.3h8.6l.3 2.7h-9.2z" fill="#e67e80"/><path d="M-4.2 7.8h8.4V9h-8.4z" fill="#859289"/><path d="M-2.4 4.2h4.8v3.6h-4.8z" fill="#ffe9a8"/><path d="M-3.2 4.3 0 1.3l3.2 3z" fill="#e67e80"/></g></g>`;

/** A thought: a course goes onto the chart, mark by mark, to the X. */
const COURSE = "M7 19 17 8 31 16 43 7.5";
const think = `<g class="vig-part vig-think"><path class="sea-grid" d="M11 2V23M26 2V23M41 2V23M0 8H52M0 17H52"/><path class="sea-coast" d="M20 25q4-4 10-3.4t9-1.4 13 2V25z"/><g data-m class="vig-plot"><g data-m class="vig-plot-in"><path class="sea-course" d="${COURSE}"/></g></g>${[[7, 19], [17, 8], [31, 16]].map(([x, y]) => `<circle class="sea-wpt" cx="${x}" cy="${y}" r="2.1"/>`).join("")}<path data-m data-o="43 7.5" class="vig-x" d="M40.4 4.9l5.2 5.2m0-5.2l-5.2 5.2"/></g>`;

/** The turn is over: land. */
const land = `<g class="vig-part vig-land"><path d="M24 25Q31 18.6 40 18t12 1v6z" fill="#d9bf8c"/><path d="M34 25q5-5.4 11-5.6l7 .4V25z" fill="#5f7a4f"/><g transform="translate(-3.5 0)"><path d="M41 19Q41.6 12.5 45 8" stroke="#8f7049" stroke-width="1.8" fill="none" stroke-linecap="round"/><g data-m data-o="44.2 12.4" class="sea-frond" stroke="#8fb06a" stroke-width="1.7" fill="none" stroke-linecap="round"><path d="M45 8q-4.4-3.4-8.6.4M45 8q-2.4-4.4-6.6-3.6M45 8q3.4-3.8 7 .2M45 8q1.4-4.4 5.4-4.2M45 8q2.6 1 3 4.4"/></g></g></g>`;

const swell = (y: number, h: number) => `<path data-m class="vig-swell" d="M-20 ${y}${`q5-${h} 10 0t10 0`.repeat(5)}V25H-20z"/>`;

export function vignette(id: string): string {
  return `<div class="sea-vig"><svg viewBox="0 0 52 25" width="52" height="25"><g class="vig-far"><path d="M1 17.5l3.6-6.4v6.4z" class="vig-far-a"/><path d="M5.4 17.5v-5l2.8 5z" class="vig-far-b"/></g><g class="vig-water vig-water1">${swell(18.6, 3)}</g>${think}${search(id)}${land}${boat}${edit}${write}${run}<g class="vig-water vig-water2">${swell(21.4, 2.6)}</g><g class="vig-rain">${[0, 1].map((k) => `<g data-m class="vig-drops vig-drops${k}">${[4, 13, 22, 31, 40, 49].map((x, i) => `<path d="M${k ? x + 4 : x} ${k ? (i % 2 ? 12 : 16) : i % 2 ? 1 : 6}l-1.6 6"/>`).join("")}</g>`).join("")}</g></svg></div>`;
}
