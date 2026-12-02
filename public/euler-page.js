import { latestEuler } from "/euler.js";

const craft = document.querySelector("#euler-craft");
const wait = document.querySelector("#euler-wait");
const when = document.querySelector("#euler-when");
const rollEl = document.querySelector("#euler-roll");
const pitchEl = document.querySelector("#euler-pitch");
const yawEl = document.querySelector("#euler-yaw");

function fixed(value) {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function show(reading) {
  if (!reading) {
    wait.hidden = false;
    craft.style.transform = "rotateZ(0deg) rotateX(0deg) rotateY(0deg)";
    rollEl.textContent = "—";
    pitchEl.textContent = "—";
    yawEl.textContent = "—";
    when.textContent = "";
    return;
  }
  wait.hidden = true;
  // Rightmost runs first: roll about the nose, then pitch, then yaw about vertical.
  craft.style.transform = `rotateZ(${reading.yaw}deg) rotateX(${-reading.pitch}deg) rotateY(${reading.roll}deg)`;
  rollEl.textContent = `${fixed(reading.roll)}°`;
  pitchEl.textContent = `${fixed(reading.pitch)}°`;
  yawEl.textContent = `${fixed(reading.yaw)}°`;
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

async function load() {
  const response = await fetch("/api/board", { cache: "no-store" });
  if (!response.ok) throw new Error("board");
  const board = await response.json();
  show(latestEuler(board.signals));
}

load().catch(() => {
  wait.hidden = false;
  wait.textContent = "Euler page unavailable.";
});
setInterval(() => {
  load().catch(() => {});
}, 2000);
