import { latestEuler } from "/euler.js";

const craft = document.querySelector("#euler-craft");
const wait = document.querySelector("#euler-wait");
const when = document.querySelector("#euler-when");
const headingEl = document.querySelector("#euler-heading");
const rollEl = document.querySelector("#euler-roll");
const pitchEl = document.querySelector("#euler-pitch");
const quatEl = document.querySelector("#euler-quat");
const calEl = document.querySelector("#euler-cal");

function fixed(value) {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function angleText(value, held) {
  if (value == null) return "—";
  return `${fixed(value)}°${held ? " held" : ""}`;
}

function signed(value) {
  if (value == null) return "None";
  const text = value.toFixed(3);
  return value >= 0 ? `+${text}` : text;
}

function show(reading) {
  if (!reading) {
    wait.hidden = false;
    craft.style.transform = "rotateZ(0deg) rotateX(0deg) rotateY(0deg)";
    headingEl.textContent = "—";
    rollEl.textContent = "—";
    pitchEl.textContent = "—";
    quatEl.textContent = "—";
    calEl.textContent = "—";
    when.textContent = "";
    return;
  }
  wait.hidden = true;
  // Rightmost runs first: roll about the nose, then pitch, then heading about vertical.
  craft.style.transform = `rotateZ(${reading.yaw}deg) rotateX(${-reading.pitch}deg) rotateY(${reading.roll}deg)`;
  headingEl.textContent = angleText(reading.heading, reading.headingHeld);
  rollEl.textContent = angleText(reading.roll, reading.rollHeld);
  pitchEl.textContent = angleText(reading.pitch, reading.pitchHeld);
  const quat = [reading.quatW, reading.quatX, reading.quatY, reading.quatZ];
  quatEl.textContent = quat.every((value) => value == null) ? "—" : `(${quat.map(signed).join(", ")})`;
  const cal = [reading.calSys, reading.calGyro, reading.calAccel, reading.calMag];
  calEl.textContent = cal.some((value) => value == null) ? "—" : cal.join("");
  if (reading.updatedAt) {
    when.textContent = `Updated ${new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(reading.updatedAt))}`;
  } else {
    when.textContent = "";
  }
}

let loading = false;
let again = false;

async function load() {
  if (loading) {
    again = true;
    return;
  }
  loading = true;
  try {
    do {
      again = false;
      const response = await fetch("/api/board", { cache: "no-store" });
      if (!response.ok) throw new Error("board");
      const board = await response.json();
      show(latestEuler(board.signals));
    } while (again);
  } finally {
    loading = false;
  }
}

load().catch(() => {
  wait.hidden = false;
  wait.textContent = "Euler page unavailable.";
});
setInterval(() => {
  load().catch(() => {});
}, 100);
