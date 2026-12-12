const DEFAULTS = [
  "http://100.109.182.59:8080/",
  "http://100.109.182.59:8081/",
];

export function safeViewUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  url.hash = "";
  return url;
}

function labelFor(url) {
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.hostname}:${port}`;
}

function customLabel(value) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.slice(0, 80);
}

export function browserViews(env = process.env) {
  return [1, 2].map((slot) => {
    const configured = env[`VIEW_${slot}_URL`];
    const url = safeViewUrl(configured) || safeViewUrl(DEFAULTS[slot - 1]);
    return {
      id: `view-${slot}`,
      label: customLabel(env[`VIEW_${slot}_LABEL`]) || labelFor(url),
      url: url.href,
    };
  });
}
