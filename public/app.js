const slider = document.querySelector("#position");
const readout = document.querySelector("#readout");
const detail = document.querySelector("#detail");
const encoderLine = document.querySelector("#encoder");
const status = document.querySelector("#status");
const statusText = document.querySelector("#status-text");
const topics = document.querySelector("#topics");
const needle = document.querySelector("#needle");

let socket = null;
let dragging = false;
let lastSent = Number(slider.value);
let userMoved = false;
let pending = null;
let commitTimer = 0;
let settleTimer = 0;
let commandEpoch = 0;
let encoderEpoch = 0;

function formatDegree(value) {
  const rounded = Math.round(Number(value) * 10) / 10;
  if (!Number.isFinite(rounded)) return "0";
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function axisPercent(value) {
  const width = slider.clientWidth;
  const fraction = (Number(value) + 180) / 360;
  if (!width) return fraction * 100;
  const thumb = 28;
  const px = thumb / 2 + fraction * (width - thumb);
  return (px / width) * 100;
}

function trackBackground(value) {
  const pct = axisPercent(value);
  const center = axisPercent(0);
  const rest = "#2c3129";
  const positive = "#e4b15a";
  const negative = "#d4784e";
  if (value >= 0) {
    return `linear-gradient(to right, ${rest} 0%, ${rest} ${center}%, ${positive} ${center}%, ${positive} ${pct}%, ${rest} ${pct}%, ${rest} 100%)`;
  }
  return `linear-gradient(to right, ${rest} 0%, ${rest} ${pct}%, ${negative} ${pct}%, ${negative} ${center}%, ${rest} ${center}%, ${rest} 100%)`;
}

function render() {
  const value = Number(slider.value);
  readout.textContent = formatDegree(value);
  slider.setAttribute("aria-valuenow", String(value));
  slider.setAttribute("aria-valuetext", `${formatDegree(value)} degrees`);
  slider.style.setProperty("--track", trackBackground(value));
  needle.style.transform = `rotate(${value}deg)`;
}

function snapToStep(value) {
  const min = Number(slider.min);
  const max = Number(slider.max);
  const step = Number(slider.step) || 1;
  const clamped = Math.min(max, Math.max(min, value));
  return Math.round((Math.round((clamped - min) / step) * step + min) * 10) / 10;
}

function describeEncoder(message, stepped) {
  const exact = formatDegree(message.position);
  const shown = formatDegree(stepped);
  if (message.raw !== message.position) {
    return `Encoder ${formatDegree(message.raw)}°, which lands at ${exact}°. Slider set to ${shown}°.`;
  }
  if (Number(shown) !== message.position) {
    return `Encoder ${exact}°. Slider set to ${shown}°.`;
  }
  return `Encoder ${exact}°.`;
}

function applyEncoder(message) {
  if (dragging) return;
  const stepped = snapToStep(message.position);
  slider.value = String(stepped);
  render();
  lastSent = stepped;
  pending = null;
  encoderEpoch = commandEpoch;
  encoderLine.textContent = describeEncoder(message, stepped);
  detail.textContent = "The slider moved to the encoder position.";
  slider.classList.add("settled");
  clearTimeout(settleTimer);
  settleTimer = setTimeout(() => slider.classList.remove("settled"), 800);
}

function commit() {
  clearTimeout(commitTimer);
  const position = Number(slider.value);
  if (position === lastSent || position === pending) return;
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    detail.textContent = "Not connected. The position was not sent.";
    return;
  }
  userMoved = true;
  pending = position;
  commandEpoch += 1;
  socket.send(JSON.stringify({ type: "set", position }));
}

function scheduleCommit() {
  clearTimeout(commitTimer);
  commitTimer = setTimeout(commit, 250);
}

slider.addEventListener("pointerdown", () => {
  dragging = true;
  clearTimeout(commitTimer);
  needle.classList.add("instant");
});

slider.addEventListener("pointerup", () => {
  dragging = false;
  needle.classList.remove("instant");
  commit();
});

slider.addEventListener("pointercancel", () => {
  dragging = false;
  needle.classList.remove("instant");
  commit();
});

slider.addEventListener("input", () => {
  render();
  if (dragging) {
    detail.textContent = `Release to move the motor to ${formatDegree(slider.value)}°.`;
    return;
  }
  scheduleCommit();
});

window.addEventListener("resize", render);

function setConnection(online) {
  status.classList.toggle("online", online);
  status.classList.toggle("offline", !online);
  statusText.textContent = online ? "Broker connected" : "Broker offline";
}

function connect() {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  socket = new WebSocket(`${protocol}//${location.host}/ws`);

  socket.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === "status") {
      setConnection(Boolean(message.mqtt));
      if (message.commandTopic && message.feedbackTopic) {
        topics.textContent = `Sends ${message.commandTopic} · reads ${message.feedbackTopic}`;
      }
      if (message.encoder && !userMoved && pending === null && !dragging) {
        applyEncoder(message.encoder);
      }
      return;
    }
    if (message.type === "accepted") {
      lastSent = message.position;
      if (pending === message.position) pending = null;
      if (commandEpoch !== encoderEpoch) {
        detail.textContent = `Commanded ${formatDegree(message.position)}°. Waiting for the encoder.`;
      }
      return;
    }
    if (message.type === "rejected") {
      if (pending !== null) pending = null;
      detail.textContent = message.error || "The position was not sent.";
      return;
    }
    if (message.type === "encoder") applyEncoder(message);
  });

  socket.addEventListener("close", () => {
    setConnection(false);
    statusText.textContent = "Reconnecting";
    setTimeout(connect, 1000);
  });
}

render();
connect();
