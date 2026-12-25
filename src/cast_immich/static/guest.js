"use strict";
const $ = (id) => document.getElementById(id);
const languages = ["en", "es", "fr"];
const language = Math.max(0, languages.indexOf(navigator.language.slice(0, 2)));
document.documentElement.lang = languages[language];
const messages = {
  connecting: ["Connecting…", "Conectando…", "Connexion en cours…"],
  welcome: [
    "Join the slideshow",
    "Únete a la presentación",
    "Rejoindre le diaporama",
  ],
  wifi: [
    "Connect to your host’s Wi-Fi, then scan the TV’s QR code or tap Join.",
    "Conéctate al wifi de tu anfitrión y escanea el código QR del televisor o pulsa Entrar.",
    "Connectez-vous au Wi-Fi de votre hôte et scannez le QR code de la TV ou appuyez sur Rejoindre.",
  ],
  device: ["Choose TV", "Elegir televisor", "Choisir la TV"],
  join: ["Join", "Entrar", "Rejoindre"],
  leave: ["Leave", "Salir", "Quitter"],
  expired: [
    "Session expired. Tap Join to reconnect.",
    "La sesión ha caducado. Pulsa Entrar para volver a conectarte.",
    "Session expirée. Appuyez sur Rejoindre pour vous reconnecter.",
  ],
  error: [
    "Check your Wi-Fi and try again.",
    "Revisa tu wifi e inténtalo de nuevo.",
    "Vérifiez votre Wi-Fi et réessayez.",
  ],
  busy: [
    "The TV or photo is unavailable. Try again shortly.",
    "El televisor o la foto no está disponible. Inténtalo más tarde.",
    "TV ou photo indisponible. Réessayez dans un instant.",
  ],
  playing: ["Now showing", "En pantalla", "À l’écran"],
  paused: ["Slideshow paused", "Presentación en pausa", "Diaporama en pause"],
  waiting: [
    "Waiting for the slideshow",
    "Esperando la presentación",
    "En attente du diaporama",
  ],
  prev: ["Previous", "Anterior", "Précédente"],
  next: ["Next", "Siguiente", "Suivante"],
  pause: ["Pause", "Pausar", "Pause"],
  resume: ["Resume", "Reanudar", "Reprendre"],
  heart: ["Like", "Me gusta", "J’aime"],
  info: ["Photo details", "Detalles de la foto", "Détails de la photo"],
  recent: ["Recently shown", "Fotos recientes", "Photos récentes"],
  albums: ["Shared albums", "Álbumes compartidos", "Albums partagés"],
  choose: [
    "Choose what to show",
    "Elige qué mostrar",
    "Que voulez-vous afficher ?",
  ],
  browse: ["Browse photos ›", "Ver fotos ›", "Voir les photos ›"],
  start: ["Play", "Reproducir", "Lire"],
  active: ["Selected", "Seleccionado", "Sélectionné"],
  empty: ["No photos here.", "No hay fotos.", "Aucune photo ici."],
  preview: ["Preview", "Vista previa", "Aperçu"],
  sending: ["Sending to TV…", "Enviando a la TV…", "Envoi à la TV…"],
  sent: ["Sent to TV", "Enviado a la TV", "Envoyé à la TV"],
  readonly: ["Viewing only", "Solo lectura", "Consultation uniquement"],
  currentSearch: ["Current search", "Búsqueda actual", "Recherche actuelle"],
  search: [
    "Search and show on TV",
    "Buscar y mostrar en la TV",
    "Rechercher et afficher sur la TV",
  ],
  example: [
    "Try “dogs OR cats”",
    "Prueba «perros OR gatos»",
    "Essayez « chiens OR chats »",
  ],
  noResults: [
    "No matching photos. Try another search.",
    "No hay fotos. Prueba otra búsqueda.",
    "Aucune photo trouvée. Essayez une autre recherche.",
  ],
  searchFailed: [
    "Search unavailable. Try again later.",
    "Búsqueda no disponible. Inténtalo más tarde.",
    "Recherche indisponible. Réessayez plus tard.",
  ],
  play: [
    "Play this album on TV",
    "Mostrar álbum en la TV",
    "Afficher cet album sur la TV",
  ],
  back: ["Previous page", "Página anterior", "Page précédente"],
  more: ["Next page", "Página siguiente", "Page suivante"],
  close: ["Close", "Cerrar", "Fermer"],
  zoom: ["Zoom", "Ampliar", "Zoom"],
  show: ["Show on TV", "Mostrar en la TV", "Afficher sur la TV"],
  photo: ["Photo", "Foto", "Photo"],
  install: ["Install remote", "Instalar mando", "Installer la télécommande"],
};
const t = (key) => messages[key][language];
document
  .querySelectorAll("[data-t]")
  .forEach((el) => (el.textContent = t(el.dataset.t)));
document.title = `Cast Immich · ${t("welcome")}`;
let state,
  timer,
  feedbackTimer,
  albums,
  browsing,
  busy = false,
  page = 1,
  slides = [],
  index = 0,
  revision = 0;
const photo = (id) => `/g/photo?id=${id}`;
function reset(message = "", connecting = false) {
  clearTimeout(timer);
  clearTimeout(feedbackTimer);
  $("feedback").textContent = "";
  albums = browsing = null;
  $("choose").hidden = $("album").hidden = false;
  revision++;
  state = null;
  $("viewer").close();
  $("large").removeAttribute("src");
  slides = [];
  for (const key of [
    "current",
    "history",
    "photos",
    "album",
    "caption",
    "name",
    "source",
    "room",
    "devices",
  ])
    $(key).replaceChildren();
  $("remote").hidden = $("albums").hidden = $("collection").hidden = true;
  $("connecting").hidden = !connecting;
  $("welcome").hidden = connecting;
  $("error").textContent = message;
  $("query").value = "";
  $("search-error").textContent = "";
}
async function api(path, token, body = {}) {
  const res = await fetch(
    "/g/" + path,
    token === undefined
      ? {}
      : {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Cast-Immich-Request": "1",
            ...(token ? { "X-CSRF-Token": token } : {}),
          },
          body: JSON.stringify(body),
        },
  );
  if (res.status === 401) {
    const message = path === "status" && !state ? "" : t("expired");
    reset(message);
    throw Error(message);
  }
  if (path === "search" && res.status === 422) throw Error(t("noResults"));
  if (path === "search" && res.status === 503) throw Error(t("searchFailed"));
  if (!res.ok) throw Error(t("busy"));
  return res.json();
}
function fail(e) {
  const message = e instanceof TypeError ? t("error") : e.message;
  const target = $("viewer").open ? "caption" : "error";
  $(target).textContent = message;
  if (target === "error") $("error").scrollIntoView({ block: "nearest" });
}
function image(id, label) {
  const img = new Image();
  img.alt = label;
  img.src = photo(id);
  img.onerror = () => {
    img.alt = t("busy");
  };
  return img;
}
function grid(key, ids) {
  $(key).replaceChildren(
    ...ids.map((id, i) => {
      const button = document.createElement("button");
      button.className = "image";
      const label = `${t("photo")} ${i + 1}`;
      button.append(image(id, `${t("preview")}: ${label}`));
      button.onclick = () => view(ids, i);
      const show = document.createElement("button");
      show.className = "send";
      show.dataset.photo = id;
      show.dataset.label = label;
      show.textContent = t("show");
      show.onclick = () => action("show?id=" + id);
      const card = document.createElement("div");
      card.append(button, show);
      return card;
    }),
  );
  syncChoices();
}
function buildAlbums(items) {
  albums = items;
  $("album").replaceChildren(
    ...items.map((item) => {
      const row = document.createElement("div");
      row.className = "album-row";
      const open = document.createElement("button");
      const name = document.createElement("strong");
      name.textContent = item.name;
      const hint = document.createElement("span");
      hint.textContent = t("browse");
      open.append(name, hint);
      open.onclick = () => browse(1, item);
      const play = document.createElement("button");
      play.className = "primary";
      play.dataset.album = item.id;
      play.dataset.label = item.name;
      play.onclick = () => action("select?album=" + item.id);
      row.append(open, play);
      return row;
    }),
  );
  $("albums").hidden = !items.length;
  syncChoices();
}
function syncChoices() {
  const selected = albums?.find((item) => item.id === state.source);
  const source = state.search_query
    ? `${t("currentSearch")}: ${state.search_query}`
    : state.current ? selected?.name || "" : "";
  if ($("source").textContent !== source) $("source").textContent = source;
  $("search").hidden = !state.controls;
  $("submit-search").disabled = busy || !$("query").value.trim();
  document.querySelectorAll("[data-album]").forEach((button) => {
    const active = button.dataset.album === state.source;
    const label = active ? t("active") : t("start");
    button.textContent = active ? `✓ ${label}` : `▶ ${label}`;
    button.setAttribute("aria-label", `${label}: ${button.dataset.label}`);
    button.disabled = busy || active || !state.controls;
    button.hidden = !state.controls && !active;
    button.parentNode.classList.toggle("selected", active);
  });
  $("play").hidden = !state.controls || browsing?.id === state.source;
  document.querySelectorAll("[data-photo]").forEach((button) => {
    const current = button.dataset.photo === state.current;
    button.hidden = !state.controls;
    button.disabled = busy || current;
    button.textContent = current ? t("playing") : t("show");
    button.setAttribute(
      "aria-label",
      `${button.textContent}: ${button.dataset.label}`,
    );
  });
}
function render(data) {
  const previous = state;
  state = data;
  if (!$("connecting").hidden) $("error").textContent = "";
  $("connecting").hidden = true;
  $("welcome").hidden = true;
  $("remote").hidden = false;
  $("room").textContent = data.room;
  const devices = $("devices");
  if (!previous || JSON.stringify(previous.rooms) !== JSON.stringify(data.rooms)) {
    devices.replaceChildren(
      ...Object.entries(data.rooms).map(([id, name]) => new Option(name, id)),
    );
    devices.hidden = devices.length < 2;
    $("room").hidden = !devices.hidden;
  }
  devices.value = data.room_id;
  devices.disabled = busy;
  let status = t(
    !data.current ? "waiting" : data.playing ? "playing" : "paused",
  );
  if (data.current && !data.controls) status += ` · ${t("readonly")}`;
  if ($("status").textContent !== status) $("status").textContent = status;
  if (previous?.current !== data.current) {
    $("current").hidden = $("actions").hidden = !data.current;
    $("current").replaceChildren();
    if (data.current) $("current").append(image(data.current, t("playing")));
  }
  $("heart").textContent =
    `${data.hearts.includes(data.current) ? "♥" : "♡"} ${t("heart")} · ${data.count}`;
  $("heart").setAttribute(
    "aria-pressed",
    String(data.hearts.includes(data.current)),
  );
  $("info").hidden = !data.details;
  $("toggle").textContent = t(data.playing ? "pause" : "resume");
  for (const id of ["toggle", "previous", "next", "show", "play"])
    $(id).disabled = !data.controls || busy;
  $("previous").disabled ||= !data.history.length;
  $("recent").hidden = !data.history.length;
  if (previous?.history.join() !== data.history.join())
    grid("history", data.history);
  if ($("viewer").open) $("show").hidden = slides[index] === data.current;
  syncChoices();
}
async function refresh() {
  clearTimeout(timer);
  const start = ++revision;
  try {
    const data = await api("status");
    if (start !== revision) return;
    if (state && state.csrf !== data.csrf) {
      reset("", true);
      return refresh();
    }
    render(data);
    if (!albums) {
      const items = await api("albums");
      if (state?.csrf !== data.csrf) return;
      buildAlbums(items);
    }
  } catch (e) {
    fail(e);
  } finally {
    if (start === revision && (state || !$("connecting").hidden))
      timer = setTimeout(refresh, 4000);
  }
}
async function action(path, body) {
  if (!state || busy) return;
  busy = true;
  clearTimeout(feedbackTimer);
  const sending =
    path === "search" || path.startsWith("select?") || path.startsWith("show?");
  $("feedback").textContent = sending ? t("sending") : "";
  $("error").textContent = "";
  render(state);
  try {
    await api(path, state.csrf, body);
    if (path === "leave") {
      reset();
      return;
    }
    $("viewer").close();
    if (sending) {
      $("feedback").textContent = t("sent");
      feedbackTimer = setTimeout(() => ($("feedback").textContent = ""), 3000);
    }
  } catch (e) {
    $("feedback").textContent = "";
    if (path === "search" && state)
      $("search-error").textContent =
        e instanceof TypeError ? t("error") : e.message;
    else fail(e);
  } finally {
    busy = false;
    if (state) await refresh();
  }
}
async function join(room) {
  reset("", true);
  try {
    await api(room ? `join?room=${encodeURIComponent(room)}` : "join", null);
    history.replaceState(null, "", "/g");
    await refresh();
  } catch (e) {
    reset();
    fail(e);
  }
}
function view(ids, i) {
  if (!ids.length) return;
  slides = ids;
  index = (i + ids.length) % ids.length;
  const id = ids[index];
  $("stage").classList.remove("zoomed");
  $("zoom").setAttribute("aria-pressed", "false");
  $("large").src = photo(id);
  $("caption").textContent = $("large").alt =
    `${t("photo")} ${index + 1} / ${ids.length}`;
  $("show").hidden = id === state.current;
  $("left").disabled = $("right").disabled = ids.length < 2;
  if (!$("viewer").open) $("viewer").showModal();
  if (state.details)
    api("info?id=" + id)
      .then((info) => {
        if (slides[index] === id && info.length)
          $("caption").textContent = $("large").alt = info.join(" · ");
      })
      .catch(fail);
}
async function browse(number, item = browsing) {
  const session = state.csrf;
  if ($("albums").ariaBusy === "true") return;
  $("albums").ariaBusy = "true";
  $("error").textContent = "";
  try {
    const data = await api(`page?album=${item.id}&page=${number}`);
    if (state?.csrf !== session) return;
    browsing = item;
    $("album").hidden = $("choose").hidden = true;
    $("name").textContent = item.name;
    page = number;
    $("page").textContent = page;
    $("more").disabled = !data.more;
    $("back").disabled = page === 1;
    $("pages").hidden = page === 1 && !data.more;
    $("empty").hidden = !!data.photos.length;
    grid("photos", data.photos);
    $("collection").hidden = false;
    $("name").focus({ preventScroll: true });
    $("return").scrollIntoView({ block: "start" });
  } catch (e) {
    fail(e);
  } finally {
    $("albums").ariaBusy = "false";
  }
}
$("join").onclick = () => join();
$("devices").setAttribute("aria-label", t("device"));
$("devices").onchange = () => join($("devices").value);
$("query").placeholder = t("example");
$("query").oninput = () => {
  $("submit-search").disabled = busy || !$("query").value.trim();
  $("search-error").textContent = "";
};
$("search").onsubmit = (event) => {
  event.preventDefault();
  const query = $("query").value.trim();
  if (!query || busy) return;
  $("query").blur();
  $("search-error").textContent = "";
  action("search", { query });
};
$("leave").onclick = () => action("leave");
$("previous").onclick = () => action("show?id=" + state.history[0]);
$("toggle").onclick = () => action(state.playing ? "pause" : "enable");
$("next").onclick = () => action("next");
$("heart").onclick = () => action("heart?id=" + state.current);
$("current").onclick = $("info").onclick = () =>
  view([state.current, ...state.history], 0);
$("return").onclick = () => {
  $("collection").hidden = true;
  $("album").hidden = $("choose").hidden = false;
  $("album").children[albums.indexOf(browsing)].firstChild.focus();
  browsing = null;
};
$("play").onclick = () => action("select?album=" + browsing.id);
$("more").onclick = () => browse(page + 1);
$("back").onclick = () => browse(page - 1);
$("show").onclick = () => action("show?id=" + slides[index]);
$("close").onclick = () => $("viewer").close();
$("zoom").onclick = () =>
  $("zoom").setAttribute(
    "aria-pressed",
    String($("stage").classList.toggle("zoomed")),
  );
$("left").onclick = () => view(slides, index - 1);
$("right").onclick = () => view(slides, index + 1);
$("viewer").onkeydown = (e) => {
  if (e.key === "ArrowLeft") $("left").click();
  if (e.key === "ArrowRight") $("right").click();
};
function swipe(el, left, right) {
  let start;
  el.ontouchstart = (e) => {
    start = e.touches.length === 1 && e.touches[0];
  };
  el.ontouchend = (e) => {
    if (
      !start ||
      el.classList.contains("zoomed") ||
      window.visualViewport?.scale > 1
    )
      return;
    const dx = e.changedTouches[0].clientX - start.clientX,
      dy = e.changedTouches[0].clientY - start.clientY;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy))
      $(dx < 0 ? left : right).click();
    start = null;
  };
}
swipe($("stage"), "right", "left");
swipe($("current"), "next", "previous");
if ("serviceWorker" in navigator && location.pathname === "/g")
  navigator.serviceWorker.register("/g-sw.js", { scope: "/g" }).catch(() => {});
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  $("install").hidden = false;
  $("install").onclick = () => {
    e.prompt();
    $("install").hidden = true;
  };
});
if (location.pathname === "/g") join(new URLSearchParams(location.search).get("room"));
else reset();
