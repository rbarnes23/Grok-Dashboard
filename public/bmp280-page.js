import { latestBmp280 } from "/bmp280.js";

const wait = document.querySelector("#sensor-wait");
const readout = document.querySelector("#sensor-readout");
const temp = document.querySelector("#sensor-temp");
const tempC = document.querySelector("#sensor-temp-c");
const pressure = document.querySelector("#sensor-pressure");
const altitude = document.querySelector("#sensor-altitude");
const when = document.querySelector("#sensor-when");

function fixed(value, digits) {
  return Number(value).toFixed(digits);
}

function show(reading) {
  if (!reading) {
    wait.hidden = false;
    readout.hidden = true;
    return;
  }
  wait.hidden = true;
  readout.hidden = false;
  temp.textContent = reading.tempF == null ? "—" : `${fixed(reading.tempF, 1)}°F`;
  tempC.textContent = reading.tempC == null ? "" : `${fixed(reading.tempC, 1)}°C`;
  if (reading.pressureHpa == null) {
    pressure.textContent = "—";
  } else {
    const inHg = reading.pressureHpa * 0.029529983071445;
    pressure.textContent = `${fixed(reading.pressureHpa, 1)} hPa · ${fixed(inHg, 2)} inHg`;
  }
  if (reading.altitudeFt == null) {
    altitude.textContent = "—";
  } else {
    altitude.textContent = `${fixed(reading.altitudeFt, 0)} ft · ${fixed(reading.altitudeM, 1)} m`;
  }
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
  show(latestBmp280(board.signals));
}

load().catch(() => {
  wait.hidden = false;
  wait.textContent = "BMP280 page unavailable.";
  readout.hidden = true;
});
setInterval(() => {
  load().catch(() => {});
}, 5000);
