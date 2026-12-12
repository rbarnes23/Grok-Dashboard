import mqtt from "mqtt";
import { WebSocket, WebSocketServer } from "ws";
import { formatCommand, motorList, parseEncoder } from "./motor-protocol.js";

// Attaches the motor slider socket to the signal board. mqttUrl is omitted in
// tests so they never open the live robot broker.
export function attachMotors(httpServer, options = {}) {
  const motors = options.motors ?? motorList(3);
  if (!motors) throw new Error("Motor count must be a whole number from 1 to 8");
  const byId = new Map(motors.map((motor) => [motor.id, motor]));
  const byFeedback = new Map(motors.map((motor) => [motor.feedbackTopic, motor]));

  let mqttOpen = false;
  const lastEncoders = new Map();
  const sockets = new WebSocketServer({ server: httpServer, path: "/ws", maxPayload: 1024 });

  function statusMessage() {
    return {
      type: "status",
      mqtt: mqttOpen,
      motors: motors.map((motor) => ({
        ...motor,
        encoder: lastEncoders.get(motor.id) ?? null,
      })),
    };
  }

  function send(socket, message) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function broadcast(message) {
    const body = JSON.stringify(message);
    for (const socket of sockets.clients) {
      if (socket.readyState === WebSocket.OPEN) socket.send(body);
    }
  }

  let mqttClient = null;
  if (options.mqttUrl) {
    mqttClient = mqtt.connect(options.mqttUrl, {
      reconnectPeriod: options.reconnectPeriod ?? 2000,
      connectTimeout: 8000,
      clientId: `grok-dashboard-${Math.random().toString(16).slice(2, 10)}`,
      username: options.username || undefined,
      password: options.password || undefined,
    });

    mqttClient.on("connect", () => {
      const topics = motors.map((motor) => motor.feedbackTopic);
      mqttClient.subscribe(topics, { qos: 0 }, (error) => {
        if (error) {
          console.error("Could not subscribe to the encoder topics");
          return;
        }
        mqttOpen = true;
        broadcast(statusMessage());
      });
    });

    mqttClient.on("offline", () => {
      mqttOpen = false;
      broadcast(statusMessage());
    });

    mqttClient.on("error", (error) => {
      console.error(`MQTT: ${error.message}`);
    });

    mqttClient.on("message", (topic, payload) => {
      const motor = byFeedback.get(topic);
      if (!motor) return;
      const encoder = parseEncoder(payload);
      if (!encoder) return;
      lastEncoders.set(motor.id, encoder);
      broadcast({ type: "encoder", motor: motor.id, raw: encoder.raw, position: encoder.position });
    });
  }

  sockets.on("connection", (socket) => {
    send(socket, statusMessage());

    const recent = new Map();
    socket.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(data.toString("utf8"));
      } catch {
        return;
      }
      if (!message || message.type !== "set") return;

      const motor = byId.get(message.motor);
      if (!motor) {
        send(socket, { type: "rejected", error: "Unknown motor." });
        return;
      }

      const now = Date.now();
      const stamps = (recent.get(motor.id) ?? []).filter((stamp) => now - stamp <= 1000);
      if (stamps.length >= 8) {
        send(socket, { type: "rejected", motor: motor.id, error: "Wait a moment before sending another position." });
        return;
      }
      stamps.push(now);
      recent.set(motor.id, stamps);

      const command = formatCommand(message.position);
      if (!command) {
        send(socket, { type: "rejected", motor: motor.id, error: "Position must be a number from -180 to 180." });
        return;
      }
      if (!mqttOpen || !mqttClient) {
        send(socket, { type: "rejected", motor: motor.id, error: "The motor broker is not connected." });
        return;
      }

      mqttClient.publish(motor.commandTopic, command.payload, { qos: 0 }, (error) => {
        if (error) {
          send(socket, { type: "rejected", motor: motor.id, error: "The position could not be sent." });
          return;
        }
        send(socket, {
          type: "accepted",
          motor: motor.id,
          position: command.position,
          payload: command.payload,
        });
      });
    });
  });

  return {
    close: async () => {
      for (const client of sockets.clients) client.terminate();
      await new Promise((resolve) => sockets.close(resolve));
      if (!mqttClient) return;
      await new Promise((resolve) => mqttClient.end(true, {}, resolve));
    },
  };
}
