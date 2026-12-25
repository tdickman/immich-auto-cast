"use strict";

const state = {
  csrf: "", revision: 0, config: null, dirty: false, timer: null, countdownTimer: null,
  mode: "setup", error: "", outputs: new Map(), histories: new Map(), historySignatures: new Map(),
  selectedOutputId: localStorage.getItem("cast-immich-output"), pendingCommands: new Map(), commandInFlight: new Set(),
  sourceDrafts: new Map(), thumbnailCache: new Map(), pendingSeeks: new Map(), autocastDeadlines: new Map(),
  rotationDeadlines: new Map(),
  thumbnailKeys: new Map(), devices: [],
  disconnectedSince: null, lastContact: null, catalogRetryAt: 0,
  albumsLoaded: false, peopleLoaded: false,
};
const form = document.querySelector("#settings-form");
const toast = document.querySelector("#toast");
const outputList = document.querySelector("#output-list");
const outputSettingsList = document.querySelector("#output-settings-list");
let requestSequence = 0;

const mutationHeaders = () => ({
  "Content-Type": "application/json",
  "X-Cast-Immich-Request": "1",
  "X-CSRF-Token": state.csrf,
});

async function request(path, options = {}) {
  const response = await fetch(path, { cache: "no-store", ...options });
  const type = response.headers.get("content-type") || "";
  const body = type.includes("application/json") ? await response.json() : null;
  if (!response.ok) {
    const error = new Error(body?.error || body?.outcome || `Request failed (${response.status})`);
    error.status = response.status;
    error.payload = body;
    throw error;
  }
  return body;
}

function mutate(path, body) {
  return request(path, {
    method: path === "/api/config" ? "PUT" : "POST",
    headers: mutationHeaders(),
    body: JSON.stringify(body),
  });
}

function outputPath(outputId, suffix) {
  return `/api/outputs/${encodeURIComponent(outputId)}${suffix}`;
}

function createRequestId() {
  const webCrypto = globalThis.crypto;
  if (typeof webCrypto?.randomUUID === "function") return webCrypto.randomUUID();
  if (typeof webCrypto?.getRandomValues === "function") {
    const bytes = webCrypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  requestSequence += 1;
  return `${Date.now().toString(36)}-${requestSequence.toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function notify(message, error = false) {
  toast.textContent = message;
  toast.className = `toast visible${error ? " error" : ""}`;
  window.clearTimeout(toast.timeout);
  toast.timeout = window.setTimeout(() => { toast.className = "toast"; }, 3600);
}

function titleCase(value) {
  return String(value || "unknown").replaceAll("_", " ").replace(/\b\w/g, character => character.toUpperCase());
}

function actionAvailable(output, command) {
  return state.disconnectedSince === null && output?.available_actions?.[command] === true;
}

function rotationEnabled(output) {
  return state.histories.get(output.id)?.rotation_enabled ?? output.coordinator?.rotation_enabled ?? true;
}

function sourceDraft(outputId) {
  if (!state.sourceDrafts.has(outputId)) {
    state.sourceDrafts.set(outputId, { pendingKind: null, searchQuery: "", searchDirty: false, changing: false });
  }
  return state.sourceDrafts.get(outputId);
}

function sourceSelection(source) {
  return source?.kind === "event" ? `event:${source.collection}` : source?.kind || "timeline";
}

function setSelectedOutput(outputId) {
  if (!state.outputs.has(outputId)) return;
  state.selectedOutputId = outputId;
  state.historySignatures.delete(outputId);
  localStorage.setItem("cast-immich-output", outputId);
  renderOverview();
  renderSelectedWorkspace();
  renderHistory(outputId);
  loadHistory(outputId).catch(error => notify(error.message, true));
}

function renderOverview() {
  const outputs = [...state.outputs.values()];
  const tabs = [...outputList.children];
  outputs.forEach((output,index) => {
    const tab = tabs[index] || document.createElement("button");
    if (!tab.parentNode) outputList.append(tab);
    tab.id = `room-tab-${index}`;
    const selected = output.id === state.selectedOutputId;
    tab.type = "button";
    tab.className = "output-tab";
    tab.dataset.outputAction = "select";
    tab.dataset.outputId = output.id;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(selected));
    tab.setAttribute("aria-controls", "selected-workspace");
    tab.tabIndex = selected ? 0 : -1;
    if (tab.textContent !== (output.name || output.id)) tab.textContent = output.name || output.id;
    if (selected) document.querySelector("#selected-workspace").setAttribute("aria-labelledby",tab.id);
  });
  tabs.slice(outputs.length).forEach(tab => tab.remove());

  const empty = outputs.length === 0;
  document.querySelector("#no-output-state").hidden = !empty;
  document.querySelector("#selected-workspace").hidden = empty;
}

function renderAutocastControl() {
  const outputId = state.selectedOutputId;
  const output = state.outputs.get(outputId);
  if (!output) return;
  const button = document.querySelector("#autocast-toggle");
  const status = document.querySelector("#autocast-status");
  button.classList.toggle("autocast-off", !output.autocast_enabled);
  button.querySelector("span:last-child").textContent = output.autocast_enabled ? "Turn off automatic playback" : "Turn on automatic playback";
  const deadline = state.autocastDeadlines.get(outputId);
  status.hidden = !output.autocast_enabled || deadline === undefined;
  if (!status.hidden) {
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const label = remaining > 0 ? `Automatic playback in ${remaining}s` : "Starting slideshow…";
    if (status.querySelector("span:last-child").textContent !== label) {
      status.querySelector("span:last-child").textContent = label;
    }
  }
}

function renderNextPhotoCountdown() {
  const countdown = document.querySelector("#next-photo-countdown");
  const output = state.outputs.get(state.selectedOutputId);
  const deadline = state.rotationDeadlines.get(state.selectedOutputId);
  const remaining = deadline === undefined ? Infinity : (deadline - Date.now()) / 1000;
  const visible = state.disconnectedSince === null
    && output?.coordinator?.state === "owned"
    && rotationEnabled(output)
    && remaining > 0
    && remaining <= 5;
  const seconds = document.querySelector("#seconds");
  seconds.hidden = !visible;
  if (visible) seconds.textContent = `Next photo in ${Math.ceil(remaining)} seconds`;
  countdown.hidden = !visible;
  if (!visible) return;
  countdown.querySelector("span").style.transform = `scaleX(${Math.min(1, remaining / 5)})`;
  countdown.setAttribute("aria-label", `Next photo in ${Math.ceil(remaining)} seconds`);
}

function renderInvite(invite) {
  const panel = document.querySelector("#room-invite");
  panel.hidden = !invite || state.disconnectedSince !== null;
  const code = document.querySelector("#room-code");
  const address = document.querySelector("#guest-address");
  if (panel.hidden) {
    code.textContent = address.textContent = "";
    address.removeAttribute("href");
    return;
  }
  if (code.textContent !== invite.code) code.textContent = invite.code;
  if (address.textContent !== invite.address) {
    address.textContent = invite.address;
    address.href = invite.address;
  }
}

document.querySelector("#copy-invite").addEventListener("click", async () => {
  const invite = state.outputs.get(state.selectedOutputId)?.invite;
  if (!invite || state.disconnectedSince !== null) return;
  const url = `${invite.address}#join=${invite.code}`;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
    } else {
      // Plain HTTP on a local network lacks the modern Clipboard API.
      const field = document.createElement("input");
      field.value = url;
      field.readOnly = true;
      document.body.append(field);
      try {
        field.select();
        if (!document.execCommand("copy")) throw new Error("Copy unavailable");
      } finally {
        field.remove();
        document.querySelector("#copy-invite").focus();
      }
    }
    notify("Guest link copied");
  } catch {
    window.prompt("Copy this guest link", url);
  }
});

function renderSelectedWorkspace() {
  const outputId = state.selectedOutputId;
  const output = state.outputs.get(outputId);
  renderInvite(output?.invite);
  if (!output) return;
  const coordinator = output.coordinator || {};
  const active = state.mode === "active" && state.disconnectedSince === null;
  const owned = coordinator.state === "owned";
  const rotationIsEnabled = rotationEnabled(output);
  const draft = sourceDraft(outputId);
  const retry = coordinator.retry_remaining_seconds;
  const healthMessage = coordinator.health_message
    ? `${coordinator.health_message}${typeof retry === "number" ? ` in ${Math.ceil(retry)}s` : ""}`
    : "";
  document.querySelector("#ownership-note").textContent = state.disconnectedSince !== null
    ? "Dashboard connection lost. Displayed information is stale; reconnecting automatically."
    : state.error || coordinator.error || healthMessage || (
    owned ? `Ready to control ${output.name || output.id}.` : "Waiting until this TV is available."
  );
  const rotation = document.querySelector("#rotation-toggle");
  const canUseRotation = output.autocast_enabled;
  rotation.dataset.command = canUseRotation && rotationIsEnabled ? "pause" : "enable";
  rotation.querySelector(".button-mark").textContent = canUseRotation && rotationIsEnabled ? "Ⅱ" : "▶";
  rotation.querySelector("span:last-child").textContent = canUseRotation && rotationIsEnabled ? "Pause slideshow" : "Resume slideshow";
  rotation.disabled = !canUseRotation || state.commandInFlight.has(`${outputId}:${rotation.dataset.command}`) || !actionAvailable(output, rotation.dataset.command);
  document.querySelector("#next-button").disabled = state.commandInFlight.has(`${outputId}:next`) || !actionAvailable(output, "next");
  const autocastCommand = output.autocast_enabled ? "autocast_disable" : "autocast_enable";
  const autocast = document.querySelector("#autocast-toggle");
  autocast.dataset.command = autocastCommand;
  autocast.disabled = state.commandInFlight.has(`${outputId}:${autocastCommand}`) || !actionAvailable(output, autocastCommand);
  const stop = document.querySelector("#stop-button");
  const canStop = actionAvailable(output, "stop");
  stop.hidden = !canStop;
  stop.disabled = state.commandInFlight.has(`${outputId}:stop`) || !canStop;
  document.querySelectorAll(".source-apply").forEach(button => { button.disabled = !active || draft.changing; });
  ["#source-kind", "#album-select", "#person-select", "#search-query", "#filter-start-date", "#filter-end-date", "#filter-city", "#filter-state", "#filter-country"].forEach(selector => {
    document.querySelector(selector).disabled = !active || draft.changing;
  });
  const source = output.source || { kind: "timeline" };
  const kind = draft.pendingKind || sourceSelection(source);
  document.querySelector("#source-kind").value = kind;
  document.querySelector("#album-select").value = kind === "album" ? source.id || "" : "";
  document.querySelector("#person-select").value = ["person", "event:recent_person_recap"].includes(kind) ? source.id || "" : "";
  const search = document.querySelector("#search-query");
  if (!draft.searchDirty && document.activeElement !== search) search.value = source.kind === "search" ? source.query || "" : draft.searchQuery;
  if (source.kind === "filter" && !draft.pendingKind) {
    document.querySelector("#filter-start-date").value = source.start_date || "";
    document.querySelector("#filter-end-date").value = source.end_date || "";
    document.querySelector("#filter-city").value = source.city || "";
    document.querySelector("#filter-state").value = source.state || "";
    document.querySelector("#filter-country").value = source.country || "";
  }
  showSourceControl(kind);
  renderAutocastControl();
  renderNextPhotoCountdown();
}

function renderStatus(payload) {
  state.disconnectedSince = null;
  state.lastContact = Date.now();
  state.csrf = payload.csrf_token || state.csrf;
  state.mode = payload.mode || "setup";
  state.error = payload.error || "";
  state.outputs = new Map((payload.outputs || []).map(output => [output.id, output]));
  for (const output of state.outputs.values()) {
    if (typeof output.autocast_remaining_seconds === "number") {
      state.autocastDeadlines.set(output.id, Date.now() + output.autocast_remaining_seconds * 1000);
    } else state.autocastDeadlines.delete(output.id);
    if (typeof output.next_photo_remaining_seconds === "number") {
      state.rotationDeadlines.set(output.id, Date.now() + output.next_photo_remaining_seconds * 1000);
    } else state.rotationDeadlines.delete(output.id);
  }
  for (const outputId of [...state.autocastDeadlines.keys()]) {
    if (!state.outputs.has(outputId)) state.autocastDeadlines.delete(outputId);
  }
  for (const outputId of [...state.rotationDeadlines.keys()]) {
    if (!state.outputs.has(outputId)) state.rotationDeadlines.delete(outputId);
  }
  if (!state.outputs.has(state.selectedOutputId)) state.selectedOutputId = state.outputs.keys().next().value || null;
  if (state.selectedOutputId) localStorage.setItem("cast-immich-output", state.selectedOutputId);
  renderServiceSignal();
  renderOverview();
  renderSelectedWorkspace();
}

function renderServiceSignal() {
  const label = document.querySelector("#service-mode");
  const dot = document.querySelector("#signal-dot");
  if (state.disconnectedSince !== null) {
    const seconds = Math.max(1, Math.floor((Date.now() - state.disconnectedSince) / 1000));
    label.textContent = `Offline · stale for ${seconds}s`;
    dot.className = "signal-dot error";
    return;
  }
  const health = [...state.outputs.values()].map(output => output.coordinator?.health || "healthy");
  const level = health.includes("fatal") || health.includes("attention")
    ? "attention" : health.includes("degraded") ? "degraded" : "healthy";
  label.textContent = level === "healthy" ? titleCase(state.mode) : titleCase(level);
  dot.className = `signal-dot ${level === "healthy" ? "active" : level}`;
}

function thumbnailKey(outputId, record) {
  return `${outputId}\u0000${record.asset_id}`;
}

function preloadThumbnail(outputId, record) {
  const key = thumbnailKey(outputId, record);
  const existing = state.thumbnailCache.get(key);
  if (existing) return existing.promise;
  const entry = { url: null, promise: null };
  entry.promise = (async () => {
    const response = await fetch(record.thumbnail_url, { cache: "no-store" });
    if (!response.ok) throw new Error("Thumbnail unavailable");
    const url = URL.createObjectURL(await response.blob());
    if (!state.thumbnailKeys.get(outputId)?.has(key)) {
      URL.revokeObjectURL(url);
      throw new Error("Thumbnail no longer needed");
    }
    entry.url = url;
    const image = new Image();
    image.src = url;
    await image.decode();
    if (!state.thumbnailKeys.get(outputId)?.has(key) || state.thumbnailCache.get(key) !== entry) throw new Error("Thumbnail no longer needed");
    return url;
  })().catch(error => {
    if (entry.url) URL.revokeObjectURL(entry.url);
    if (state.thumbnailCache.get(key) === entry) state.thumbnailCache.delete(key);
    throw error;
  });
  state.thumbnailCache.set(key, entry);
  return entry.promise;
}

function usePreloadedThumbnail(image, outputId, record) {
  const key = thumbnailKey(outputId, record);
  image.dataset.thumbnailKey = key;
  const entry = state.thumbnailCache.get(key);
  if (entry?.url) image.src = entry.url;
  else preloadThumbnail(outputId, record).then(url => {
    if (image.dataset.thumbnailKey === key) image.src = url;
  }).catch(() => {
    if (image.dataset.thumbnailKey === key) image.src = record.thumbnail_url;
  });
}

function updateThumbnailCache(outputId, records) {
  const current = new Set(records.map(record => thumbnailKey(outputId, record)));
  state.thumbnailKeys.set(outputId, current);
  for (const [key, entry] of state.thumbnailCache) {
    if (!key.startsWith(`${outputId}\u0000`) || current.has(key)) continue;
    if (entry.url) URL.revokeObjectURL(entry.url);
    state.thumbnailCache.delete(key);
  }
  records.forEach(record => { preloadThumbnail(outputId, record).catch(() => {}); });
}

async function loadHistory(outputId) {
  if (!outputId) return;
  const payload = await request(outputPath(outputId, "/history"));
  if (!state.outputs.has(outputId)) return;
  state.histories.set(outputId, payload);
  const records = [...(payload.current ? [payload.current] : []), ...(payload.records || []), ...(payload.upcoming || [])];
  updateThumbnailCache(outputId, records);
  renderOverview();
  if (state.selectedOutputId === outputId) {
    renderSelectedWorkspace();
    renderHistory(outputId);
  }
}

function renderGallery(selector, records, emptyMessage, renderRecord) {
  const list = document.querySelector(selector);
  if (!records.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = emptyMessage;
    list.replaceChildren(empty);
  } else list.replaceChildren(...records.map(renderRecord));
}

function immichPhotoUrl(assetId) {
  const base = state.config?.immich?.url;
  if (!base) return "#";
  try {
    return new URL(`photos/${encodeURIComponent(assetId)}`, `${base.replace(/\/+$/, "")}/`).href;
  } catch (_error) {
    return "#";
  }
}

function photoLink(outputId, record, label, className = "photo-media") {
  const link = document.createElement("a");
  link.className = className;
  link.href = immichPhotoUrl(record.asset_id);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.setAttribute("aria-label", `${label} in Immich`);
  const image = document.createElement("img");
  usePreloadedThumbnail(image, outputId, record);
  image.alt = label;
  link.append(image);
  return link;
}

function relativeTime(value) {
  const date = new Date(value);
  const seconds = Math.round((date.getTime() - Date.now()) / 1000);
  if (!Number.isFinite(seconds)) return "Recently";
  if (Math.abs(seconds) < 60) return "Just now";
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const units = [
    ["year", 31536000], ["month", 2592000], ["day", 86400],
    ["hour", 3600], ["minute", 60],
  ];
  const [unit, size] = units.find(([_unit, unitSize]) => Math.abs(seconds) >= unitSize) || units.at(-1);
  return formatter.format(Math.round(seconds / size), unit);
}

function photoCard(outputId, kind, record, index, canSeek) {
  const id = kind === "history" ? record.event_id : record.asset_id;
  const pending = state.pendingSeeks.get(outputId);
  const seekKey = `${kind}:${id}`;
  const isPending = pending === seekKey;
  const card = document.createElement("article");
  card.className = `photo-record ${kind === "upcoming" ? "upcoming-record" : "history-record"}${isPending ? " pending" : ""}`;
  card.style.animationDelay = `${index * 45}ms`;
  const visual = document.createElement("div");
  visual.className = "photo-visual";
  visual.append(photoLink(outputId, record, kind === "upcoming" ? `Upcoming photo ${index + 1}` : "Recently shown photo"));

  const button = document.createElement("button");
  button.type = "button";
  button.className = "photo-action photo-jump";
  button.textContent = isPending ? "…" : "▶";
  button.setAttribute("aria-label", isPending ? "Playing from this photo" : "Show this photo");
  button.title = isPending ? "Playing from this photo" : "Show this photo";
  button.disabled = !canSeek || pending !== undefined;
  if (!canSeek) button.title = "Playback controls are unavailable for this TV";
  button.addEventListener("click", () => performSeek(outputId, kind, id));
  visual.append(button);

  const caption = document.createElement("div");
  caption.className = "photo-caption";
  const metadata = document.createElement(kind === "history" ? "time" : "strong");
  if (kind === "history") {
    metadata.dateTime = record.confirmed_at;
    metadata.title = new Date(record.confirmed_at).toLocaleString();
    metadata.textContent = relativeTime(record.confirmed_at);
  } else metadata.textContent = `NEXT ${String(index + 1).padStart(2, "0")}`;
  caption.append(metadata);
  card.append(visual);
  card.append(caption);
  return card;
}

function renderHistory(outputId) {
  if (state.selectedOutputId !== outputId) return;
  const payload = state.histories.get(outputId);
  if (!payload) {
    document.querySelector("#history-count").textContent = "0";
    document.querySelector("#upcoming-count").textContent = "0";
    renderGallery("#current-list", [], "Loading this room…", () => {});
    renderGallery("#history-list", [], "Loading this room…", () => {});
    renderGallery("#upcoming-list", [], "Loading this room…", () => {});
    return;
  }
  const records = payload.records || [];
  const upcoming = payload.upcoming || [];
  document.querySelector("#history-count").textContent = String(records.length);
  document.querySelector("#upcoming-count").textContent = String(upcoming.length);
  const output = state.outputs.get(outputId);
  const canSeek = actionAvailable(output, "next");
  const seekPending = state.pendingSeeks.has(outputId);
  document.querySelector("#history-list").setAttribute("aria-busy", String(seekPending));
  document.querySelector("#upcoming-list").setAttribute("aria-busy", String(seekPending));
  const signature = JSON.stringify([
    [payload.current?.asset_id, payload.current?.thumbnail_url],
    records.map(record => [record.event_id, record.confirmed_at, record.thumbnail_url]),
    upcoming.map(record => [record.asset_id, record.thumbnail_url]),
    canSeek,
    state.pendingSeeks.get(outputId),
    Math.floor(Date.now() / 60000),
  ]);
  if (state.historySignatures.get(outputId) === signature) return;
  state.historySignatures.set(outputId, signature);
  renderGallery("#current-list", payload.current ? [payload.current] : [], "No photo is currently casting.", record => {
    const article = document.createElement("article");
    article.className = "current-record";
    article.append(photoLink(outputId, record, "Currently displayed photo", "current-media"));
    return article;
  });
  renderGallery("#history-list", records, "No confirmed photos yet.", (record, index) => {
    return photoCard(outputId, "history", record, index, canSeek);
  });
  renderGallery("#upcoming-list", upcoming, "The next photos will appear when the slideshow starts.", (record, index) => {
    return photoCard(outputId, "upcoming", record, index, canSeek);
  });
}

function showSourceControl(kind) {
  document.querySelector("#album-source").style.display = kind === "album" ? "grid" : "none";
  document.querySelector("#person-source").style.display = ["person", "event:recent_person_recap"].includes(kind) ? "grid" : "none";
  document.querySelector("#search-source").style.display = kind === "search" ? "block" : "none";
  document.querySelector("#filter-source").style.display = kind === "filter" ? "block" : "none";
}

async function applySource(outputId, source, message) {
  const draft = sourceDraft(outputId);
  draft.changing = true;
  if (state.selectedOutputId === outputId) renderSelectedWorkspace();
  try {
    await mutate(outputPath(outputId, "/source"), source);
    if (source.kind === "search") draft.searchDirty = false;
    draft.pendingKind = null;
    state.historySignatures.delete(outputId);
    notify(message);
    await refreshOutput(outputId);
  } catch (error) {
    draft.pendingKind = null;
    notify(error.message, true);
  } finally {
    draft.changing = false;
    if (state.selectedOutputId === outputId) renderSelectedWorkspace();
  }
}

async function performControl(outputId, command) {
  const key = `${outputId}:${command}`;
  if (state.commandInFlight.has(key)) return;
  const requestId = state.pendingCommands.get(key) || createRequestId();
  state.pendingCommands.set(key, requestId);
  state.commandInFlight.add(key);
  renderOverview();
  renderSelectedWorkspace();
  try {
    const result = await mutate(outputPath(outputId, `/controls/${command}`), { request_id: requestId });
    state.pendingCommands.delete(key);
    state.commandInFlight.delete(key);
    notify(titleCase(result.outcome));
    await refreshOutput(outputId);
  } catch (error) {
    if (error.status) state.pendingCommands.delete(key);
    state.commandInFlight.delete(key);
    notify(titleCase(error.message), true);
    await refreshOutput(outputId);
  }
}

async function performSeek(outputId, targetKind, targetId) {
  if (state.pendingSeeks.has(outputId)) return;
  state.pendingSeeks.set(outputId, `${targetKind}:${targetId}`);
  state.historySignatures.delete(outputId);
  renderHistory(outputId);
  try {
    const result = await mutate(outputPath(outputId, "/seek"), { request_id: createRequestId(), target_kind: targetKind, target_id: targetId });
    notify(titleCase(result.outcome));
    await refreshOutput(outputId);
  } catch (error) {
    notify(titleCase(error.message), true);
    await refreshOutput(outputId);
  } finally {
    state.pendingSeeks.delete(outputId);
    state.historySignatures.delete(outputId);
    renderHistory(outputId);
  }
}

async function refreshOutput(outputId) {
  const status = await request("/api/status");
  renderStatus(status);
  if (state.outputs.has(outputId)) await loadHistory(outputId);
}

async function refresh() {
  try {
    const status = await request("/api/status");
    renderStatus(status);
    void refreshCatalogs();
    const outputId = state.selectedOutputId;
    if (outputId) await loadHistory(outputId);
  } catch (error) {
    if (error.status === 409) {
      await loadConfig();
      notify("Settings changed elsewhere. Your draft is preserved; review and apply again.", true);
    } else if (error.status) notify(error.message, true);
    else {
      if (state.disconnectedSince === null) state.disconnectedSince = Date.now();
      renderServiceSignal();
      renderSelectedWorkspace();
    }
  }
}

function setReceiverOptions(select, selectedUuid) {
  select.replaceChildren(new Option("Choose a Chromecast device", ""));
  state.devices.forEach(device => select.add(new Option(`${device.friendly_name} · ${device.uuid}`, device.uuid)));
  if (selectedUuid && ![...select.options].some(option => option.value === selectedUuid)) {
    select.add(new Option(`Configured · ${selectedUuid}`, selectedUuid));
  }
  select.value = selectedUuid || "";
}

const outputNumberFields = new Set([
  "web_qr_every",
  "discovery_timeout", "load_timeout", "interval", "idle_debounce", "cooldown",
  "recent_history", "candidate_batch", "autocast_delay",
  "video_max_duration", "web_qr_size", "web_qr_inset_x", "web_qr_inset_y", "web_qr_opacity", "web_qr_quiet_zone",
]);

function outputField(labelText, field, value, options = {}) {
  const label = document.createElement("label");
  label.textContent = labelText;
  let control;
  if (field === "uuid") {
    control = document.createElement("select");
    setReceiverOptions(control, value);
  } else if (options.choices) {
    control = document.createElement("select");
    for (const [key, text] of Object.entries(options.choices)) control.add(new Option(text, key));
    control.value = value;
  } else if (field === "web_qr_position" || field === "caption_position") {
    control = document.createElement("select");
    for (const [label, position] of [
      ["Bottom left", "bottom-left"], ["Bottom right", "bottom-right"],
      ["Top left", "top-left"], ["Top right", "top-right"],
    ]) control.add(new Option(label, position));
    control.value = value || "bottom-left";
  } else if (["video_muted", "guest_controls", "guest_history", "guest_details", "show_web_qr", "web_qr_lossless", "show_device_time",
              "pair_portraits", "show_location", "show_date", "web_qr_caption"].includes(field)) {
    control = document.createElement("input");
    control.type = "checkbox";
    control.checked = value ?? field === "video_muted";
  } else {
    control = document.createElement("input");
    if (outputNumberFields.has(field)) {
      control.type = "number";
      control.min = options.min || "0.1";
      if (options.max) control.max = options.max;
      control.step = options.step || "0.1";
    }
    control.value = value ?? "";
  }
  control.required = control.type !== "checkbox";
  control.dataset.outputField = field;
  label.append(control);
  return label;
}

function makeOutputSettingsRow(output) {
  const row = document.createElement("article");
  row.className = "output-settings-row";
  const heading = document.createElement("div");
  heading.className = "output-row-heading";
  const title = document.createElement("strong");
  title.textContent = output.name || output.id || "New room";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "text-button remove-output";
  remove.dataset.settingsAction = "remove";
  remove.textContent = "Remove";
  heading.append(title, remove);
  const basics = document.createElement("div");
  basics.className = "output-fields";
  basics.append(
    outputField("Stable ID", "id", output.id), outputField("Display name", "name", output.name),
    outputField("Chromecast device", "uuid", output.uuid), outputField("Seconds per photo", "interval", output.interval),
  );
  const presentation = document.createElement("fieldset");
  const photoLegend = document.createElement("legend");
  photoLegend.textContent = "Photo presentation";
  const photoFields = document.createElement("div");
  photoFields.className = "output-fields advanced-output-fields";
  photoFields.append(
    outputField("Render resolution", "resolution", output.resolution ?? "720p", {
      choices: { "720p": "720p · 1280 × 720", "1080p": "1080p · 1920 × 1080", "4k": "4K · 3840 × 2160" },
    }),
    outputField("Photo layout", "photo_fit", output.photo_fit ?? "fit", {
      choices: { fit: "Fit · black borders", blur: "Fit · blurred background", fill: "Fill · crop to screen" },
    }),
    outputField("Pair consecutive portraits", "pair_portraits", output.pair_portraits),
    outputField("Caption size", "caption_size", output.caption_size ?? "medium", {
      choices: { small: "Small", medium: "Medium", large: "Large" },
    }),
    outputField("Caption corner", "caption_position", output.caption_position ?? "bottom-right"),
    outputField("Show device time", "show_device_time", output.show_device_time),
    outputField("Show capture date", "show_date", output.show_date ?? true),
    outputField("Show location", "show_location", output.show_location ?? true),
  );
  const photoHint = document.createElement("p");
  photoHint.className = "field-hint";
  photoHint.textContent = "720p is recommended. Cast limits still images to 720p; larger frames use more memory and bandwidth. For pairs, captions and remote controls refer to the left photo.";
  presentation.append(photoLegend, photoFields, photoHint);
  const advanced = document.createElement("details");
  advanced.className = "output-row-advanced";
  const summary = document.createElement("summary");
  summary.textContent = "Advanced room settings";
  const fields = document.createElement("div");
  fields.className = "output-fields advanced-output-fields";
  fields.append(
    outputField("Discovery timeout", "discovery_timeout", output.discovery_timeout),
    outputField("Load timeout", "load_timeout", output.load_timeout),
    outputField("Idle status debounce", "idle_debounce", output.idle_debounce),
    outputField("Failure cooldown", "cooldown", output.cooldown),
    outputField("Repeat exclusion", "recent_history", output.recent_history, { min: "1", step: "1" }),
    outputField("Candidate batch", "candidate_batch", output.candidate_batch, { min: "1", step: "1" }),
    outputField("Automatic playback delay (seconds)", "autocast_delay", output.autocast_delay),
    outputField("Maximum video seconds", "video_max_duration", output.video_max_duration),
    outputField("Mute videos", "video_muted", output.video_muted),
    outputField("QR code size (1-6)", "web_qr_size", output.web_qr_size, { min: "1", max: "6", step: "0.25" }),
    outputField("QR corner", "web_qr_position", output.web_qr_position),
    outputField("Horizontal inset", "web_qr_inset_x", output.web_qr_inset_x, { min: "0", max: "640", step: "1" }),
    outputField("Vertical inset", "web_qr_inset_y", output.web_qr_inset_y, { min: "0", max: "360", step: "1" }),
    outputField("QR surround opacity (%)", "web_qr_opacity", output.web_qr_opacity, { min: "0", max: "100", step: "1" }),
    outputField("Use lossless PNG for QR", "web_qr_lossless", output.web_qr_lossless),
    outputField("QR quiet zone (modules)", "web_qr_quiet_zone", output.web_qr_quiet_zone, { min: "0", max: "8", step: "1" }),
  );
  const qrHint = document.createElement("p");
  qrHint.className = "field-hint qr-placement-hint";
  qrHint.textContent = "A quiet zone of 4 is recommended for scanning; 0 removes it. Lossless PNG sharpens the QR but uses more bandwidth.";
  fields.append(qrHint);
  advanced.append(summary, fields);
  const sharing = document.createElement("fieldset");
  sharing.className = "sharing";
  const legend = document.createElement("legend");
  legend.textContent = "Guest remote";
  const permissions = document.createElement("div");
  permissions.className = "output-fields";
  permissions.append(
    outputField("Show guest QR code", "show_web_qr", output.show_web_qr),
    outputField("Allow playback controls", "guest_controls", output.guest_controls ?? true),
    outputField("Share recent photos", "guest_history", output.guest_history ?? true),
    outputField("Share dates, places and captions", "guest_details", output.guest_details),
  );
  const hint = document.createElement("p");
  hint.className = "field-hint";
  hint.textContent = "Anyone with the code can see the current photo for two hours. Playback controls let guests search the full Immich library and display photos outside shared albums. The shared album list limits browsing and album selection. Saving settings ends guest sessions.";
  const albums = document.createElement("details");
  const chooser = document.createElement("summary");
  chooser.textContent = "Choose shared albums";
  const approved = document.createElement("input");
  approved.type = "hidden";
  approved.dataset.outputField = "guest_albums";
  approved.value = output.guest_albums || "";
  const choices = document.createElement("div");
  albums.append(chooser,approved,choices);
  albums.ontoggle = async () => {
    if (!albums.open) return;
    choices.textContent = "Loading albums…";
    try {
      const all = await request("/api/albums");
      const ids = new Set(approved.value.split(",").filter(Boolean));
      const names = new Map(all.map(a=>[a.id,a.name]));
      ids.forEach(id=>{ if (!names.has(id)) names.set(id,`Unavailable album: ${id}`); });
      choices.textContent = names.size ? "" : "No albums found.";
      names.forEach((name,id) => {
        const label = document.createElement("label");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = ids.has(id);
        box.onchange = () => {
          if (box.checked) ids.add(id); else ids.delete(id);
          approved.value = [...ids].join(",");
          state.dirty = true;
        };
        label.append(box,name);
        choices.append(label);
      });
    } catch { choices.textContent = "Albums unavailable. Check Immich and reopen to retry."; }
  };
  const invite = document.createElement("button");
  invite.type = "button";
  invite.className = "inline-button";
  invite.hidden = !output.show_web_qr;
  invite.textContent = "Get guest address and room code";
  const link = document.createElement("p");
  link.setAttribute("role","status");
  invite.onclick = async () => {
    try {
      const data = await request(outputPath(output.id,"/invite"));
      link.textContent = `${data.address} · ${data.code} · Valid for at least 30 minutes`;
    } catch { link.textContent = "Save the room with guest QR enabled first."; }
  };
  sharing.append(legend,hint,permissions,albums,invite,link);
  const qrTiming = document.createElement("div");
  qrTiming.className = "output-fields advanced-output-fields";
  qrTiming.append(
    outputField("Show QR every N frames (1 = always)", "web_qr_every", output.web_qr_every ?? 1, { min: "1", max: "100", step: "1" }),
    outputField("Add “Scan to control the slideshow”", "web_qr_caption", output.web_qr_caption),
  );
  permissions.after(qrTiming);
  row.append(heading, basics, presentation, sharing, advanced);
  return row;
}

function updateRemoveButtons() {
  const buttons = outputSettingsList.querySelectorAll('[data-settings-action="remove"]');
  buttons.forEach(button => { button.disabled = buttons.length === 1; });
}

function renderOutputSettings(outputs) {
  outputSettingsList.replaceChildren(...outputs.map(makeOutputSettingsRow));
  updateRemoveButtons();
}

function nextOutputId(name, existingIds) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "output";
  let candidate = base;
  let suffix = 2;
  while (existingIds.has(candidate)) candidate = `${base}-${suffix++}`;
  existingIds.add(candidate);
  return candidate;
}

function outputFromTemplate(template, { id, name, uuid }) {
  return {
    id, name, uuid,
    discovery_timeout: template.discovery_timeout ?? 10,
    load_timeout: template.load_timeout ?? 15,
    interval: template.interval ?? 20,
    resolution: template.resolution,
    photo_fit: template.photo_fit,
    pair_portraits: template.pair_portraits,
    caption_size: template.caption_size,
    caption_position: template.caption_position,
    show_location: template.show_location,
    show_date: template.show_date,
    web_qr_every: template.web_qr_every,
    web_qr_caption: template.web_qr_caption,
    idle_debounce: template.idle_debounce ?? 3,
    cooldown: template.cooldown ?? 15,
    recent_history: template.recent_history ?? 25,
    candidate_batch: template.candidate_batch ?? 50,
    autocast_delay: template.autocast_delay ?? 30,
    video_max_duration: template.video_max_duration ?? 30,
    video_muted: template.video_muted ?? true,
    show_device_time: template.show_device_time ?? false,
    show_web_qr: false,
    web_qr_size: template.web_qr_size ?? 2,
    web_qr_position: template.web_qr_position ?? "bottom-left",
    web_qr_inset_x: template.web_qr_inset_x ?? 36,
    web_qr_inset_y: template.web_qr_inset_y ?? 36,
    web_qr_opacity: template.web_qr_opacity ?? 75,
    web_qr_lossless: template.web_qr_lossless ?? false,
    web_qr_quiet_zone: template.web_qr_quiet_zone ?? 4,
  };
}

function addDiscoveredOutputs(devices) {
  const blankRows = [...outputSettingsList.querySelectorAll(".output-settings-row")]
    .filter(row => !row.querySelector('[data-output-field="uuid"]').value);
  const configuredUuids = new Set(
    [...outputSettingsList.querySelectorAll('[data-output-field="uuid"]')]
      .map(select => select.value)
      .filter(Boolean),
  );
  const existingIds = new Set(
    [...outputSettingsList.querySelectorAll('[data-output-field="id"]')].map(input => input.value),
  );
  const template = collectConfig().outputs[0] || {};
  let added = 0;
  for (const device of devices) {
    if (!device.uuid || configuredUuids.has(device.uuid)) continue;
    const name = device.friendly_name || `Room ${outputSettingsList.children.length + 1}`;
    const blankRow = blankRows.shift();
    if (blankRow) {
      blankRow.querySelector('[data-output-field="uuid"]').value = device.uuid;
      const nameInput = blankRow.querySelector('[data-output-field="name"]');
      if (!nameInput.value || nameInput.value === "Chromecast" || /^Room \d+$/.test(nameInput.value)) {
        nameInput.value = name;
        blankRow.querySelector(".output-row-heading strong").textContent = name;
      }
      configuredUuids.add(device.uuid);
      added += 1;
      continue;
    }
    const id = nextOutputId(name, existingIds);
    outputSettingsList.append(makeOutputSettingsRow(outputFromTemplate(template, { id, name, uuid: device.uuid })));
    configuredUuids.add(device.uuid);
    added += 1;
  }
  if (added) {
    state.dirty = true;
    updateRemoveButtons();
  }
  return added;
}

function setFormValues(values) {
  state.config = structuredClone(values);
  if (state.dirty) return;
  for (const section of ["immich", "relay", "service"]) {
    for (const [key, value] of Object.entries(values[section] || {})) {
      const control = form.elements.namedItem(`${section}.${key}`);
      if (control) control.value = value ?? "";
    }
  }
  renderOutputSettings(values.outputs || []);
}

async function loadConfig() {
  const payload = await request("/api/config");
  state.csrf = payload.csrf_token || state.csrf;
  state.revision = payload.revision;
  setFormValues(payload.values);
  const keyInput = form.elements.namedItem("immich.api_key");
  const managed = payload.api_key_source === "environment";
  keyInput.disabled = managed;
  document.querySelector("#key-status").textContent = managed
    ? "Managed by CAST_IMMICH_API_KEY; browser replacement is disabled."
    : payload.api_key_configured ? "A key is configured. Leave blank to preserve it." : "No key configured.";
}

function collectConfig() {
  const result = structuredClone(state.config || {});
  for (const section of ["immich", "relay", "service"]) {
    result[section] ||= {};
    form.querySelectorAll(`[name^="${section}."]`).forEach(control => {
      if (!control.disabled) result[section][control.name.slice(section.length + 1)] = control.type === "number" ? Number(control.value) : control.value;
    });
  }
  result.outputs = [...outputSettingsList.querySelectorAll(".output-settings-row")].map(row => {
    const output = {};
    row.querySelectorAll("[data-output-field]").forEach(control => {
      output[control.dataset.outputField] = control.type === "number"
        ? Number(control.value)
        : control.type === "checkbox" ? control.checked : control.value;
    });
    return output;
  });
  delete result.chromecast;
  delete result.rotation;
  return result;
}

async function loadAlbums() {
  const albums = await request("/api/albums");
  const select = document.querySelector("#album-select");
  select.replaceChildren(new Option("Choose an album", ""));
  albums.forEach(album => select.add(new Option(`${album.name} (${album.asset_count})`, album.id)));
  state.albumsLoaded = true;
}

async function loadPeople() {
  const people = await request("/api/people");
  const select = document.querySelector("#person-select");
  select.replaceChildren(new Option("Choose a person", ""));
  people.forEach(person => select.add(new Option(person.name, person.id)));
  state.peopleLoaded = true;
}

async function refreshCatalogs(force = false) {
  if (!force && state.albumsLoaded && state.peopleLoaded) return;
  if (!force && Date.now() < state.catalogRetryAt) return;
  state.catalogRetryAt = Date.now() + 30000;
  await Promise.allSettled([
    state.albumsLoaded ? Promise.resolve() : loadAlbums(),
    state.peopleLoaded ? Promise.resolve() : loadPeople(),
  ]);
}

outputList.addEventListener("click", event => {
  const action = event.target.closest("[data-output-action]");
  if (!action) return;
  setSelectedOutput(action.dataset.outputId);
});
outputList.addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const tabs = [...outputList.querySelectorAll('[role="tab"]')];
  if (!tabs.length) return;
  const current = Math.max(0, tabs.indexOf(event.target));
  const target = event.key === "Home" ? tabs[0]
    : event.key === "End" ? tabs[tabs.length - 1]
    : tabs[(current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
  event.preventDefault();
  setSelectedOutput(target.dataset.outputId);
  target.focus();
});

outputSettingsList.addEventListener("click", event => {
  const action = event.target.closest("[data-settings-action]");
  if (action?.dataset.settingsAction !== "remove") return;
  if (outputSettingsList.children.length <= 1) return;
  action.closest(".output-settings-row").remove();
  state.dirty = true;
  updateRemoveButtons();
});
outputSettingsList.addEventListener("input", event => {
  if (event.target.dataset.outputField === "name" || event.target.dataset.outputField === "id") {
    const row = event.target.closest(".output-settings-row");
    row.querySelector(".output-row-heading strong").textContent = row.querySelector('[data-output-field="name"]').value || row.querySelector('[data-output-field="id"]').value || "New room";
  }
});

form.addEventListener("input", () => { state.dirty = true; });
form.addEventListener("submit", async event => {
  event.preventDefault();
  const button = document.querySelector("#save-button");
  button.disabled = true;
  try {
    const payload = await mutate("/api/config", { revision: state.revision, config: collectConfig() });
    state.dirty = false;
    state.revision = payload.config.revision;
    state.config = payload.config.values;
    notify("Settings applied");
    await Promise.all([loadConfig(), refresh()]);
  } catch (error) {
    if (error.status === 409) {
      await loadConfig();
      notify("Settings changed elsewhere. Your draft is preserved; review and apply again.", true);
    } else notify(error.message, true);
  } finally { button.disabled = false; }
});

document.querySelector("[data-settings-action='add']").addEventListener("click", () => {
  const template = state.config?.outputs?.[0] || {};
  const existing = new Set([...outputSettingsList.querySelectorAll('[data-output-field="id"]')].map(input => input.value));
  let number = outputSettingsList.children.length + 1;
  while (existing.has(`output-${number}`)) number += 1;
  const output = outputFromTemplate(template, {
    id: `output-${number}`,
    name: `Room ${number}`,
    uuid: "",
  });
  outputSettingsList.append(makeOutputSettingsRow(output));
  state.dirty = true;
  updateRemoveButtons();
});

document.querySelector("#reset-button").addEventListener("click", () => {
  state.dirty = false;
  setFormValues(state.config || {});
  notify("Draft reset");
});
document.querySelector("#open-settings-button").addEventListener("click", () => {
  const settings = document.querySelector(".settings-section");
  settings.open = true;
  settings.querySelector("summary").focus();
  settings.scrollIntoView({ behavior: "auto", block: "start" });
});
document.querySelector("#rotation-toggle").addEventListener("click", event => performControl(state.selectedOutputId, event.currentTarget.dataset.command));
document.querySelector("#autocast-toggle").addEventListener("click", event => performControl(state.selectedOutputId, event.currentTarget.dataset.command));
document.querySelector("#next-button").addEventListener("click", () => performControl(state.selectedOutputId, "next"));
document.querySelector("#stop-button").addEventListener("click", () => { if (window.confirm("End playback on this TV, including other apps, and turn off automatic playback?")) performControl(state.selectedOutputId, "stop"); });
document.querySelector("#source-kind").addEventListener("change", event => {
  const outputId = state.selectedOutputId;
  const kind = event.currentTarget.value;
  sourceDraft(outputId).pendingKind = kind === "timeline" ? null : kind;
  showSourceControl(kind);
  if (kind === "timeline") applySource(outputId, { kind }, "Using the full timeline");
  else if (kind.startsWith("event:") && kind !== "event:recent_person_recap") {
    const collection = kind.slice("event:".length);
    applySource(outputId, { kind: "event", collection }, `Using ${event.currentTarget.selectedOptions[0].textContent}`);
  }
});
document.querySelector("#album-select").addEventListener("change", event => {
  const outputId = state.selectedOutputId;
  if (event.currentTarget.value) applySource(outputId, { kind: "album", id: event.currentTarget.value }, `Using ${event.currentTarget.selectedOptions[0].textContent}`);
});
document.querySelector("#person-select").addEventListener("change", event => {
  const outputId = state.selectedOutputId;
  if (!event.currentTarget.value) return;
  const personRecap = document.querySelector("#source-kind").value === "event:recent_person_recap";
  const source = personRecap
    ? { kind: "event", collection: "recent_person_recap", id: event.currentTarget.value }
    : { kind: "person", id: event.currentTarget.value };
  applySource(outputId, source, `${personRecap ? "Recapping" : "Showing"} ${event.currentTarget.selectedOptions[0].textContent}`);
});
document.querySelector("#search-source").addEventListener("submit", event => {
  event.preventDefault();
  const outputId = state.selectedOutputId;
  const query = document.querySelector("#search-query").value.trim();
  if (query) applySource(outputId, { kind: "search", query }, `Searching for “${query}”`);
});
document.querySelector("#search-query").addEventListener("input", event => {
  const draft = sourceDraft(state.selectedOutputId);
  draft.searchDirty = true;
  draft.searchQuery = event.currentTarget.value;
});
document.querySelector("#filter-source").addEventListener("submit", event => {
  event.preventDefault();
  const source = { kind: "filter" };
  for (const field of ["start_date", "end_date", "city", "state", "country"]) {
    const value = document.querySelector(`#filter-${field.replaceAll("_", "-")}`).value.trim();
    if (value) source[field] = value;
  }
  if (Object.keys(source).length > 1) applySource(state.selectedOutputId, source, "Using date and location filters");
  else notify("Choose at least one date or location filter", true);
});
document.querySelector("#discover-button").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "Scanning…";
  try {
    const payload = await mutate("/api/discovery", {});
    state.devices = payload.devices || [];
    outputSettingsList.querySelectorAll('[data-output-field="uuid"]').forEach(select => setReceiverOptions(select, select.value));
    const added = event.isTrusted ? addDiscoveredOutputs(state.devices) : 0;
    if (added) {
      notify(`Found ${state.devices.length} Chromecast devices; added ${added} room${added === 1 ? "" : "s"}. Save changes to activate.`);
    } else if (state.devices.length) {
      notify(`Found ${state.devices.length} Chromecast device${state.devices.length === 1 ? "" : "s"}${event.isTrusted ? "; all are already configured" : ""}`);
    } else notify("No Chromecast devices found");
  } catch (error) { notify(error.message, true); }
  finally { button.disabled = false; button.textContent = "Scan the network"; }
});

async function boot() {
  try { await loadConfig(); await Promise.all([refreshCatalogs(true), refresh()]); }
  catch (error) { notify(error.message, true); }
  document.querySelector("#discover-button").click();
  state.timer = window.setInterval(refresh, 3500);
  state.countdownTimer = window.setInterval(() => {
    renderAutocastControl();
    renderNextPhotoCountdown();
    if (state.disconnectedSince !== null) renderServiceSignal();
  }, 250);
}

boot();
