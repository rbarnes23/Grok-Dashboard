const list = document.querySelector("#motors");
const template = document.querySelector("#motor-template");
const status = document.querySelector("#status");
const statusText = document.querySelector("#status-text");

const motors = new Map();
let socket = null;

function formatDegree(value) {
  const rounded = Math.round(Number(value) * 10) / 10;
  if (!Number.isFinite(rounded)) return "0";
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function axisPercent(slider, value) {
  const width = slider.clientWidth;
  const fraction = (Number(value) + 180) / 360;
  if (!width) return fraction * 100;
  const thumb = 28;
  const px = thumb / 2 + fraction * (width - thumb);
  return (px / width) * 100;
}

function trackBackground(slider, value) {
  const pct = axisPercent(slider, value);
  const center = axisPercent(slider, 0);
  const rest = "#2c3129";
  const positive = "#e4b15a";
  const negative = "#d4784e";
  if (value >= 0) {
    return `linear-gradient(to right, ${rest} 0%, ${rest} ${center}%, ${positive} ${center}%, ${positive} ${pct}%, ${rest} ${pct}%, ${rest} 100%)`;
  }
  return `linear-gradient(to right, ${rest} 0%, ${rest} ${pct}%, ${negative} ${pct}%, ${negative} ${center}%, ${rest} ${center}%, ${rest} 100%)`;
}

function render(motor) {
  const value = Number(motor.slider.value);
  motor.readout.textContent = formatDegree(value);
  motor.slider.setAttribute("aria-valuenow", String(value));
  motor.slider.setAttribute("aria-valuetext", `${formatDegree(value)} degrees`);
  motor.slider.style.setProperty("--track", trackBackground(motor.slider, value));
  motor.needle.style.transform = `rotate(${value}deg)`;
}

function snapToStep(slider, value) {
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

function applyEncoder(motor, message) {
  if (motor.dragging) return;
  const stepped = snapToStep(motor.slider, message.position);
  motor.slider.value = String(stepped);
  render(motor);
  motor.lastSent = stepped;
  motor.pending = null;
  motor.encoderEpoch = motor.commandEpoch;
  motor.encoder.textContent = describeEncoder(message, stepped);
  motor.detail.textContent = "The slider moved to the encoder position.";
  motor.slider.classList.add("settled");
  clearTimeout(motor.settleTimer);
  motor.settleTimer = setTimeout(() => motor.slider.classList.remove("settled"), 800);
}

function commit(motor) {
  clearTimeout(motor.commitTimer);
  const position = Number(motor.slider.value);
  if (position === motor.lastSent || position === motor.pending) {
    const reported = motor.encoder.textContent.startsWith("Encoder ") && !motor.encoder.textContent.includes("not reported");
    motor.detail.textContent = reported
      ? "The slider moved to the encoder position."
      : "Release to move this motor.";
    return;
  }
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    motor.detail.textContent = "Not connected. The position was not sent.";
    return;
  }
  motor.userMoved = true;
  motor.pending = position;
  motor.commandEpoch += 1;
  socket.send(JSON.stringify({ type: "set", motor: motor.id, position }));
}

function scheduleCommit(motor) {
  clearTimeout(motor.commitTimer);
  motor.commitTimer = setTimeout(() => commit(motor), 250);
}

function addMotor(info) {
  const fragment = template.content.cloneNode(true);
  const root = fragment.querySelector(".motor");
  const slider = root.querySelector(".position");
  const motor = {
    id: info.id,
    root,
    slider,
    readout: root.querySelector(".readout-value"),
    detail: root.querySelector(".detail"),
    encoder: root.querySelector(".encoder"),
    needle: root.querySelector(".needle"),
    topics: root.querySelector(".topics"),
    dragging: false,
    lastSent: 0,
    userMoved: false,
    pending: null,
    commitTimer: 0,
    settleTimer: 0,
    commandEpoch: 0,
    encoderEpoch: 0,
  };

  root.querySelector(".motor-title").textContent = `Motor ${info.id}`;
  motor.topics.textContent = `Sends ${info.commandTopic} · reads ${info.feedbackTopic}`;
  slider.setAttribute("aria-label", `Motor ${info.id} position in degrees`);

  slider.addEventListener("pointerdown", () => {
    motor.dragging = true;
    clearTimeout(motor.commitTimer);
    motor.needle.classList.add("instant");
  });
  slider.addEventListener("pointerup", () => {
    motor.dragging = false;
    motor.needle.classList.remove("instant");
    commit(motor);
  });
  slider.addEventListener("pointercancel", () => {
    motor.dragging = false;
    motor.needle.classList.remove("instant");
    commit(motor);
  });
  slider.addEventListener("input", () => {
    render(motor);
    if (motor.dragging) {
      motor.detail.textContent = `Release to move motor ${motor.id} to ${formatDegree(slider.value)}°.`;
      return;
    }
    scheduleCommit(motor);
  });

  motors.set(info.id, motor);
  list.append(root);
  render(motor);
  if (info.encoder) applyEncoder(motor, info.encoder);
}

function applyStatus(message) {
  status.classList.toggle("online", Boolean(message.mqtt));
  status.classList.toggle("offline", !message.mqtt);
  statusText.textContent = message.mqtt ? "Broker connected" : "Broker offline";
  if (!Array.isArray(message.motors)) return;
  if (motors.size === 0) {
    for (const info of message.motors) addMotor(info);
    return;
  }
  for (const info of message.motors) {
    const motor = motors.get(info.id);
    if (!motor || !info.encoder || motor.userMoved || motor.pending !== null || motor.dragging) continue;
    applyEncoder(motor, info.encoder);
  }
}

window.addEventListener("resize", () => {
  for (const motor of motors.values()) render(motor);
});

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
      applyStatus(message);
      return;
    }
    const motor = motors.get(message.motor);
    if (!motor) return;
    if (message.type === "accepted") {
      motor.lastSent = message.position;
      if (motor.pending === message.position) motor.pending = null;
      if (motor.commandEpoch !== motor.encoderEpoch) {
        motor.detail.textContent = `Commanded ${formatDegree(message.position)}°. Waiting for the encoder.`;
      }
      return;
    }
    if (message.type === "rejected") {
      if (motor.pending !== null) motor.pending = null;
      motor.detail.textContent = message.error || "The position was not sent.";
      return;
    }
    if (message.type === "encoder") applyEncoder(motor, message);
  });

  socket.addEventListener("close", () => {
    status.classList.remove("online");
    status.classList.add("offline");
    statusText.textContent = "Reconnecting";
    setTimeout(connect, 1000);
  });
}

connect();
