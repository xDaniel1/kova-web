const studies = [
  [
    "a",
    "Current",
    "Compare bike routes in a bright split workspace.",
    "Tompkins Square",
    "Williamsburg",
    "24 min",
    "3.8 mi",
  ],
  [
    "b",
    "Signal",
    "Follow the subway from a full-screen night map and departure board.",
    "Grand St",
    "Bedford Av",
    "18 min",
    "3 lines",
  ],
  [
    "c",
    "Folio",
    "Explore a five-stop walk in an illustrated neighborhood journal.",
    "Astor Place",
    "Seward Park",
    "52 min",
    "2.4 mi",
  ],
];
const icons = {
  arrow: "M4 12h16m-6-6 6 6-6 6",
  target:
    "M12 2v4m0 12v4M2 12h4m12 0h4M12 5a7 7 0 1 0 .01 0M12 10a2 2 0 1 0 .01 0",
  save: "M6 3h12v18l-6-4-6 4z",
  back: "M20 12H4m6-6-6 6 6 6",
  bike: "M6 13a4 4 0 1 0 .01 0M18 13a4 4 0 1 0 .01 0M6 17l5-9 3 9H6m12 0L13 4h-3M8 8h7",
  train:
    "M5 14V5Q5 2 12 2T19 5v9q0 3-3 3H8q-3 0-3-3M5 10h14M8 14h1m6 0h1M9 17l-4 5m10-5 4 5",
  walk: "M14 4a1 1 0 1 0 .01 0M5 12l3-4 5-1 3 5 4 1M13 7l-3 7 5 3 1 5m-6-8-2 5-4 2",
};
const icon = (k) =>
  `<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="${icons[k]}"/></svg>`;
const logo = "<strong><i></i>Kova</strong>";
function render() {
  const m = studies.findIndex((s) => s[0] === location.hash.slice(1));
  document.body.className = ["current", "signal", "folio"][m] || "gallery";
  if (m < 0) {
    document.body.innerHTML = `<main>${logo}<small>ASTRA &nbsp; / &nbsp; NYC</small><h1>Three ways through New York.</h1><section>${studies.map(([id, name, line]) => `<a href="#${id}"><img src="${id}.jpg" alt=""><h2>${id.toUpperCase()} &nbsp; ${name} ${icon("arrow")}</h2><p>${line}</p></a>`).join("")}</section></main>`;
    return;
  }
  const [id, name, , start, end, time, dist] = studies[m];
  const stops = [
    "Astor Place",
    "Tompkins Square",
    "Katz’s Delicatessen",
    "Orchard Street",
    end,
  ];
  const notes = [
    "Start at the Alamo cube.",
    "Pause beneath the elms.",
    "Pick up a pastrami sandwich.",
    "Browse the vintage shops.",
    "Finish by the library.",
  ];
  const rows = [
    ["Fastest route", "Mostly flat", "Williamsburg Bridge"],
    ["Grand St", "Broadway–Lafayette St", "14 St / 6 Av", "Bedford Av"],
    stops,
  ][m];
  const save = `<button class="save">${icon("save")}<span>Save</span></button>`;
  document.body.innerHTML = `<header><a href="#" aria-label="All designs">${icon("back")}${logo}</a><small>${["Directions", "NYC &nbsp; / &nbsp; TRANSIT", "City walks"][m]}</small>${save}</header>
 <div class="map"><div class="art">${atlas(m, false, innerWidth < 760)}</div><aside><button aria-label="Zoom in">+</button><button aria-label="Zoom out">−</button><button aria-label="Fit route">${icon("target")}</button></aside></div>
 <article><small>${["BIKE &nbsp; / &nbsp; NEW YORK", "● &nbsp; DEPARTURES &nbsp; / &nbsp; 20:42", "No. 01 &nbsp; / &nbsp; MANHATTAN"][m]}</small>
 <h1>${["Your ride", "Grand St → Bedford Av", "An East Side<br><em>afternoon.</em>"][m]}</h1>
 ${!m ? `<div class="fields"><div>◉ &nbsp; ${start}</div><div>● &nbsp; ${end}</div></div>` : ""}
 <div class="summary">${icon(["bike", "train", "walk"][m])}<b>${time}</b> <span>${dist}</span> &nbsp; · &nbsp; ${["Arrive 4:36 PM", "2 transfers", "5 stops"][m]}</div>
 <section>${rows
   .map(
     (r, i) =>
       `<button class="row"><u>${m === 1 ? "DFLL"[i] : i + 1}</u><div><b>${r}</b><p>${[["Via Delancey St", "Via Allen St", "Via Grand St"], ["Board uptown", "Change to F", "Walk to L train", "Exit at Driggs Av"], notes][m][i]}</p></div><b>${
         [
           ["24 min", "28 min", "31 min"],
           ["20:45", "20:47", "20:52", "21:00"],
           ["Start", "12 min", "18 min", "9 min", "13 min"],
         ][m][i]
       }</b></button>`,
   )
   .join("")}</section>
 <button class="go"><span>${["View steps", "Track trip", "Begin walk"][m]}</span>${icon("arrow")}</button></article>`;
  const $ = (s) => document.querySelector(s),
    art = $(".art");
  let z = 1,
    x = 0,
    y = 0,
    current = 0,
    tracking = false;
  function move() {
    art.style.transform = `translate(${x}px,${y}px) scale(${z})`;
  }
  const points = [
    [],
    [
      [252, 485],
      [390, 430],
      [425, 535],
      [960, 324],
    ],
    [
      [272, 222],
      [390, 190],
      [398, 290],
      [355, 452],
      [385, 533],
    ],
  ][m];
  function select(i) {
    current = i;
    document
      .querySelectorAll(".row")
      .forEach((r, j) => r.classList.toggle("active", i === j));
    if (!m) {
      $(".summary b").textContent = ["24 min", "28 min", "31 min"][i];
      $(".summary span").textContent = ["3.8 mi", "4.1 mi", "4.4 mi"][i];
      $(".summary").lastChild.textContent =
        " · Arrive " + ["4:36", "4:40", "4:43"][i] + " PM";
      art.innerHTML = atlas(m, i, innerWidth < 760);
    } else {
      x = y = 0;
      z = 1;
      move();
      const svg = art.firstChild,
        pt = svg.createSVGPoint();
      [pt.x, pt.y] = points[i];
      const pos = pt.matrixTransform(svg.getScreenCTM()),
        rect = art.getBoundingClientRect();
      z = 1.65;
      x = (rect.left + rect.width / 2 - pos.x) * z;
      y = (rect.top + rect.height / 2 - pos.y) * z;
      move();
    }
  }
  document
    .querySelectorAll(".row")
    .forEach((r, i) => (r.onclick = () => select(i)));
  if (!m) select(0);
  $(".save").onclick = () => {
    const b = $(".save span");
    b.textContent = b.textContent === "Save" ? "Saved" : "Save";
  };
  $("aside").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b === e.currentTarget.lastChild) {
      z = 1;
      x = y = 0;
    } else
      z = Math.max(
        0.85,
        Math.min(3, z + (b.textContent === "+" ? 0.25 : -0.25)),
      );
    move();
  };
  art.onpointerdown = (e) => art.setPointerCapture(e.pointerId);
  art.onpointermove = (e) => {
    if (art.hasPointerCapture(e.pointerId)) {
      x += e.movementX;
      y += e.movementY;
      move();
    }
  };
  $(".go").onclick = () => {
    if (!m) {
      tracking = !tracking;
      $(".go span").textContent = tracking ? "Back to routes" : "View steps";
      document.querySelectorAll(".row").forEach((r, i) => {
        r.hidden = tracking && i !== current;
      });
      if (tracking)
        $("section").insertAdjacentHTML(
          "beforeend",
          `<p class="steps">1 &nbsp; Head south via ${["Avenue A", "Allen St", "Grand St"][current]}<br>2 &nbsp; Cross the Williamsburg Bridge<br>3 &nbsp; Turn north toward Bedford Av</p>`,
        );
      else $(".steps").remove();
    } else {
      select(tracking ? (current + 1) % rows.length : 0);
      tracking = true;
      $(".go span").textContent =
        current === rows.length - 1 ? "Restart" : "Next stop";
      $(".active").scrollIntoView({ block: "nearest" });
    }
  };
}
onhashchange = render;
render();
