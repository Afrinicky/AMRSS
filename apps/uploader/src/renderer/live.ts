/**
 * The live upload window the tray opens.
 *
 * It shows one thing: what the uploader is doing, as it does it — results
 * WHONET has written, batches sent, anything held back and why. Nothing here
 * changes a setting; it is a window onto the uploads, not a place to
 * reconfigure them.
 */

import { api, type LiveEvent, type LiveSummary } from "./api.js";

const MAX_LINES = 400;

const feed = document.getElementById("feed")!;
const note = document.getElementById("note")!;
let lines: LiveEvent[] = [];

function say(text: string): void {
  note.textContent = text;
  note.style.display = text ? "" : "none";
}

function time(at: string): string {
  const parsed = new Date(at);
  return Number.isNaN(parsed.getTime())
    ? "--:--:--"
    : parsed.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function line(event: LiveEvent): HTMLLIElement {
  const item = document.createElement("li");
  item.className = event.level;
  const when = document.createElement("time");
  when.dateTime = event.at;
  when.textContent = time(event.at);
  const text = document.createElement("span");
  // Text, never markup: a message can quote a code typed at the bench.
  text.textContent = event.text;
  item.append(when, text);
  return item;
}

function draw(): void {
  feed.replaceChildren(...lines.map(line));
  say(lines.length ? "" : "Nothing yet. This updates as results are entered in WHONET and uploaded.");
}

function relative(value: string | null): string {
  if (!value) return "Never";
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(value).toLocaleDateString();
}

function summarise(summary: LiveSummary): void {
  document.body.dataset.state = summary.state;
  const title = summary.facility ? `Live upload — ${summary.facility}` : "Live upload";
  document.getElementById("title")!.textContent = title;
  document.title = `AMRSS — ${title}`;
  document.getElementById("state")!.textContent = summary.stateText;
  document.getElementById("waiting")!.textContent =
    summary.waiting === null ? "—" : summary.waiting.toLocaleString();
  document.getElementById("platform")!.textContent =
    summary.onPlatform === null ? "—" : summary.onPlatform.toLocaleString();
  document.getElementById("last")!.textContent = relative(summary.lastUploadAt);
  lastSummary = summary;
}

let lastSummary: LiveSummary | null = null;

document.getElementById("clear")!.addEventListener("click", () => {
  lines = [];
  draw();
  void api.liveClear();
});
document.getElementById("close")!.addEventListener("click", () => void api.liveClose());
document.getElementById("open")!.addEventListener("click", () => void api.liveOpenUploader());

api.onLiveEvent((event) => {
  lines = [event, ...lines].slice(0, MAX_LINES);
  draw();
});
api.onLiveSummary((summary) => summarise(summary));

// "Last upload" is relative, so it is redrawn as time passes.
setInterval(() => {
  if (lastSummary) summarise(lastSummary);
}, 30_000);

void api.liveState().then(({ summary, events }) => {
  summarise(summary);
  lines = events;
  draw();
});
