// Illustrated East River atlas. Coordinates are schematic, in local drawing units.
function atlas(mode, route, mobile) {
  const [water, land, block, road, park, ink, line] = [
    ["#98d4fa", "#f9f8f4", "#e7e5e1", "#fff", "#acdcae", "#53637a", "#1762fc"],
    [
      "#101623",
      "#252d39",
      "#1c232e",
      "#394354",
      "#28443f",
      "#9eabba",
      "#bcfa53",
    ],
    [
      "#bad6d1",
      "#f7efd9",
      "#eadfc7",
      "#fff9ea",
      "#bbcf9e",
      "#65594a",
      "#ac4128",
    ],
    ["#9ecfcf", "#f7f5ef", "#e1e6e0", "#fff", "#aed69c", "#415851", "#ff502e"],
  ][mode];
  let seed = 15;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const west =
    "M-900 -900H750L710 0 690 105 666 175 639 215 615 300 610 362 633 456 624 511 596 547 516 595 380 656 220 760 100 900 -900 1300Z";
  const east =
    "M995 -900L907 5 893 108 848 180 837 228 804 319 818 342 799 426 811 490 791 583 750 630 710 690 570 800 520 900 505 1400H1900V-900Z";
  const path = (d, c, w, extra = "") =>
    `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" ${extra}/>`;
  const label = (x, y, t, a = 0, s = 12, b = 500, c = ink) =>
    `<text transform="translate(${x} ${y}) rotate(${a})" fill="${c}" font-size="${s}" font-weight="${b}" text-anchor="middle">${t}</text>`;
  let svg = `<rect x="-1500" y="-1200" width="4000" height="3200" fill="${water}"/>`;
  for (const [i, d] of [west, east].entries()) {
    svg += `<defs><clipPath id="shore${i}"><path d="${d}"/></clipPath></defs><path d="${d}" fill="${land}" stroke="${park}" stroke-width="5"/><g clip-path="url(#shore${i})">`;
    for (const [top, bottom, angle] of i
      ? [
          [-600, 590, 17],
          [590, 1300, -12],
        ]
      : [
          [-600, 290, 26],
          [290, 1300, -21],
        ]) {
      svg += `<svg x="-500" y="${top}" width="2200" height="${bottom - top}" viewBox="-500 ${top} 2200 ${bottom - top}"><g transform="rotate(${angle} 500 ${top})">`;
      for (let x = -600; x < 1800; x += 92)
        for (let y = top - 600; y < bottom + 600; y += 34) {
          let green = rand() < 0.038;
          svg += `<rect x="${x}" y="${y}" width="85" height="29" rx="3" fill="${green ? park : block}"/>`;
          if (!green)
            for (let j = 0; j < 4; j++)
              svg += `<rect x="${x + 3 + j * 20}" y="${y + 3}" width="${12 + rand() * 7}" height="${12 + rand() * 11}" fill="${ink}" opacity=".074"/>`;
        }
      for (let x = -600; x < 1800; x += 184)
        svg += path(`M${x - 3} ${top - 600}v2200`, road, 10);
      svg += "</g></svg>";
    }
    svg += "</g>";
  }
  for (let k = 0; k < 13; k++)
    svg += path(`M${812 - k * 2} ${368 + k * 20}l-27 -5`, land, 8);
  svg += path(
    "M700 -50L669 102Q595 218 598 355L621 462Q628 523 548 561L382 636",
    park,
    19,
  );
  const streets = [
    "M-100 286L295 289 511 290 616 289",
    "M48 604L600 392",
    "M245 627L151 382 354 -35",
    "M402 607L283 292 472 -95",
    "M507 588L397 289 551 -25",
    "M550 562L451 287 619 -54",
    "M638 180L119 -73",
    "M829 208L1290 349",
    "M806 461L1280 606",
    "M832 187L705 602 630 860",
    "M-30 710L395 548 645 490 794 445 1280 591",
    "M230 503L714 746 1400 604",
    "M155 590L606 814",
  ];
  for (const d of streets)
    svg += path(d, ink, 11, 'opacity=".22"') + path(d, road, 8);
  svg += path("M329 120l73 36 -34 68 -73 -36Z", park, 0).replace(
    'fill="none"',
    `fill="${park}"`,
  );
  for (const l of [
    [353, 167, "Tompkins", 26],
    [347, 180, "Square", 26],
    [444, 91, "E A S T   V I L L A G E", 0, 14, 700],
    [323, 359, "L O W E R", 0, 15, 700],
    [323, 378, "E A S T   S I D E", 0, 15, 700],
    [170, 517, "CHINATOWN", 0, 15, 700],
    [969, 379, "W I L L I A M S B U R G", 0, 16, 700],
    [846, 733, "BROOKLYN", 0, 18, 700],
    [728, 276, "E a s t   R i v e r", -78, 17],
    [660, 664, "Manhattan Bridge", 27],
    [428, 731, "Brooklyn Bridge", 26],
    [522, 279, "E Houston St"],
    [398, 484, "Grand St", -21],
    [486, 166, "Avenue C", -64],
    [281, 212, "1st Avenue", -64],
    [535, 465, "Clinton St", 69],
    [936, 229, "N 7th St", 17],
    [1010, 514, "Broadway", 17],
    [72, 348, "Bowery", -64],
    [201, 43, "Union Square"],
    [117, 228, "N O H O", 0, 14, 700],
    [905, 611, "SOUTH SIDE", 0, 14, 700],
    [575, 358, "East River Park", 79],
    [975, 116, "McCarren Park"],
    [728, 410, "", 0],
    [705, 504, "Williamsburg Bridge", -16],
    [251, 579, "Canal St", -21],
    [554, 33, "E 14th St", 26],
    [397, 252, "E 4th St", 26],
  ])
    svg += label(...l);
  for (const [x, y, t] of [
    [515, 116, "Café Mogador"],
    [478, 358, "Essex Market"],
    [258, 453, "Tenement Museum"],
    [185, 162, "The Public"],
    [866, 321, "Domino Park"],
    [977, 452, "Peter Luger"],
    [420, 622, "Pier 35"],
    [944, 176, "Brooklyn Bowl"],
    [119, 406, "New Museum"],
    [595, 220, "East River Track"],
    [800, 548, "Ferry"],
    [326, 40, "Stuyvesant Sq"],
  ]) {
    svg +=
      `<circle cx="${x}" cy="${y}" r="5" fill="${ink}" stroke="${land}" stroke-width="2"/>` +
      label(x, y + 18, t, 0, 12, 600);
  }
  if (mode === 1)
    for (const [d, c] of [
      ["M120 0L656 258 880 248 1120 320", "#8896aa"],
      ["M190 750L240 480 390 423 288 194 420 -90", "#ff8544"],
      ["M0 420L344 288 520 -70", "#5cb5fc"],
    ])
      svg += path(d, c, 4);
  const routes = [
    [
      [343, 179],
      [294, 280],
      [397, 289],
      [494, 525],
      [645, 490],
      [794, 445],
      [912, 480],
      [956, 339],
    ],
    [
      [252, 485],
      [390, 430],
      [425, 535],
      [645, 490],
      [794, 445],
      [912, 480],
      [960, 324],
    ],
    [
      [272, 222],
      [307, 150],
      [390, 190],
      [343, 288],
      [398, 290],
      [445, 416],
      [355, 452],
      [385, 533],
    ],
    [
      [349, 168],
      [394, 190],
      [450, 288],
      [544, 548],
      [645, 490],
      [794, 445],
      [829, 456],
      [864, 331],
      [933, 352],
    ],
  ];
  const p = routes[mode].slice();
  if (route)
    p.splice(
      1,
      2,
      ...(route === 1
        ? [
            [283, 292],
            [375, 539],
          ]
        : [
            [294, 280],
            [350, 433],
            [455, 391],
          ]),
    );
  const d = "M" + p.join(" ");
  if (!mode && !route)
    svg += path("M343 179L283 292 375 539 494 525", "#869ebd", 7);
  svg +=
    `<g stroke-linecap="round" stroke-linejoin="round">` +
    path(d, "#14214155", 14) +
    path(d, mode === 1 ? "#121922" : "white", 11) +
    path(d, line, 7, mode === 2 ? 'stroke-dasharray="2 11"' : "") +
    "</g>";
  p.forEach(([x, y], i) => {
    if (
      i &&
      i < p.length - 1 &&
      !(mode === 1 || (mode === 2 && [2, 4, 6].includes(i)))
    )
      return;
    svg += `<circle cx="${x}" cy="${y}" r="${mode === 2 ? 16 : i && i < p.length - 1 ? 6 : 12}" stroke="${mode === 1 ? "#141920" : "white"}" stroke-width="3" fill="${line}"/>`;
    if (mode < 2 && (i === 0 || i === p.length - 1)) {
      const title = mode
        ? i
          ? "Bedford Av"
          : "Grand St"
        : i
          ? "Williamsburg"
          : "Tompkins Sq";
      const size = mobile ? 24 : 15;
      const w = title.length * size * 0.55 + 26;
      const cx = x + (mobile ? (i ? -46 : 42) : 0);
      const cy = y + (i ? -1 : mode ? 1 : -1) * (size + 23);
      svg +=
        `<rect x="${cx - w / 2}" y="${cy - size}" width="${w}" height="${size * 2}" rx="8" fill="${mode ? "#bcfa53" : "#14223b"}"/>` +
        label(
          cx,
          cy + size * 0.35,
          title,
          0,
          size,
          700,
          mode ? "#11151d" : "white",
        );
    }
    if (mode === 2)
      svg += label(
        x,
        y + 5,
        [0, 2, 4, 6, 7].indexOf(i) + 1,
        0,
        14,
        700,
        "white",
      );
  });
  return `<svg viewBox="${mobile ? (mode === 2 ? "30 63 620 560" : "185 -25 860 780") : mode === 2 ? " -240 -100 1200 930" : "0 -30 1230 870"}" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg">${svg}</svg>`;
}
