"use strict";
const API = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p/w342";
const BATCH = 12;
const PLATFORMS = [
  { name: "Netflix", ids: [8, 1796] },
  { name: "Prime Video", ids: [119, 2100] },
  { name: "Disney+", ids: [337] },
];
const app = document.getElementById("app");

function load(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem("mfds." + key)); return v ?? fallback; }
  catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem("mfds." + key, JSON.stringify(value)); } catch { /* stockage indisponible */ }
}

const state = {
  apiKey: load("apiKey", ""),
  leavingKey: load("leavingKey", ""),
  leaving: load("leaving", { date: 0, items: {} }), // départs annoncés, gardés 24 h
  prefs: load("prefs", { type: "movie", platforms: PLATFORMS.map(p => p.name), min: 7, ages: [], excluded: [16], sort: "note", from: "", to: "", maxRun: "", leaving: false }),
  hidden: load("hidden", {}),
  later: load("later", {}),
  notes: load("notes", {}),
  results: null,
  shown: {},
  queue: [],
  pages: null, // numéros des pages TMDB restant à lire
  loading: false,
  error: "",
  generation: 0,
  homeScroll: 0,
  moreFilters: false,
  genres: {},
  message: "",
  undo: null,
};

// Pastilles d'âge (aucune cochée : pas de filtre). 16 = animation, décochée par défaut.
const AGES = [["0", "Tous publics"], ["10", "10 ans"], ["12", "12 ans"], ["16", "16 ans"], ["18", "18 et +"]];
if (!state.prefs.excluded) state.prefs.excluded = [16];
if (!state.prefs.ages) {
  const max = state.prefs.age;
  state.prefs.ages = max === "" || max === undefined ? []
    : AGES.map(([v]) => v).filter(v => Number(v) <= Number(max));
  delete state.prefs.age;
}

// Ancienne pastille « Non indiqué » : ces titres sont désormais toujours affichés.
state.prefs.ages = state.prefs.ages.filter(v => v !== "?");

if (!state.prefs.sort) state.prefs.sort = "note";

// Oublie les résultats : la prochaine ouverture de l'accueil relance la recherche.
function resetSearch() {
  state.results = null;
  state.shown = {};
  state.queue = [];
  state.pages = null;
  state.error = "";
  state.loading = false;
  state.generation++;
}

// Répare les séries enregistrées avec un mauvais type par la version précédente.
for (const name of ["hidden", "later"]) {
  state[name] = Object.fromEntries(Object.values(state[name])
    .map(m => ({ ...m, type: m.type === "movie" ? "movie" : "tv" }))
    .map(m => [m.type + ":" + m.id, m]));
  save(name, state[name]);
}

// Crée un élément sans jamais interpréter les textes venus des API comme du HTML.
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v);
  }
  el.append(...children.filter(c => c !== null && c !== undefined && c !== false));
  return el;
}

async function tmdb(path, params = {}) {
  const url = new URL(API + path);
  url.search = new URLSearchParams({ language: "fr-FR", ...params });
  const headers = {};
  // Un jeton v4 est long ; une clé v3 fait 32 caractères.
  if (state.apiKey.length > 40) headers.Authorization = "Bearer " + state.apiKey;
  else url.searchParams.set("api_key", state.apiKey);
  const res = await fetch(url, { headers });
  if (res.status === 401) throw new Error("Clé TMDB refusée. Vérifiez-la dans les réglages.");
  if (!res.ok) throw Object.assign(new Error("TMDB ne répond pas (erreur " + res.status + ")."), { status: res.status });
  return res.json();
}

const selected = () => PLATFORMS.filter(p => state.prefs.platforms.includes(p.name));
const keyOf = (type, id) => type + ":" + id;
const titleOf = m => m.title || m.name;
const yearOf = m => (m.release_date || m.first_air_date || "").slice(0, 4);
const score = m => "TMDB " + m.vote_average.toFixed(1).replace(".", ",") + " / 10";

// Plateformes choisies où le titre est inclus dans l'abonnement en France.
function platformsOf(detail) {
  const flat = detail["watch/providers"]?.results?.FR?.flatrate || [];
  return selected().flatMap(p => {
    const found = flat.find(f => p.ids.includes(f.provider_id));
    return found ? [{ name: p.name, logo: found.logo_path }] : [];
  });
}
function logos(platforms) {
  return platforms?.length ? h("span", { class: "logos" }, ...platforms.map(p => p.logo
    ? h("img", { src: "https://image.tmdb.org/t/p/w92" + p.logo, alt: p.name, title: p.name })
    : h("span", { class: "muted" }, p.name))) : null;
}
const getDetail = (type, id) => tmdb(`/${type}/${id}`, {
  append_to_response: "watch/providers,external_ids," + (type === "movie" ? "release_dates" : "content_ratings") });

// Âge minimum conseillé en France : 0 pour tous publics, null si TMDB ne l'indique pas.
function ageOf(type, d) {
  const fr = list => list?.results?.find(r => r.iso_3166_1 === "FR");
  const labels = type === "movie"
    ? (fr(d.release_dates)?.release_dates || []).map(r => r.certification)
    : [fr(d.content_ratings)?.rating];
  const ages = labels.map(l => /^(u|tp|tous publics?)$/i.test(l || "") ? 0 : Number(/\d+/.exec(l || "")?.[0] ?? NaN))
    .filter(n => !Number.isNaN(n));
  return ages.length ? Math.max(...ages) : null;
}
function ageAllowed(type, d) {
  if (!state.prefs.ages.length) return true;
  const age = ageOf(type, d);
  if (age === null) return true; // âge inconnu : on garde le titre
  const pill = age >= 18 ? "18" : age >= 16 ? "16" : age >= 12 ? "12" : age >= 10 ? "10" : "0";
  return state.prefs.ages.includes(pill);
}

async function loadGenres(type) {
  if (state.genres[type]) return;
  state.genres[type] = []; // évite de redemander pendant le chargement
  try {
    state.genres[type] = (await tmdb(`/genre/${type}/list`)).genres;
    render();
  } catch { delete state.genres[type]; }
}

// Départs prochains (API Streaming Availability), rangés par « type:identifiant TMDB ».
const SERVICES = { netflix: "Netflix", prime: "Prime Video", disney: "Disney+" };
let leavingRequest = null;

async function fetchLeaving() {
  const items = {};
  let cursor = "";
  // 20 pages au plus, pour ménager le quota gratuit.
  for (let page = 0; page < 20; page++) {
    const url = new URL("https://api.movieofthenight.com/v4/changes");
    url.search = new URLSearchParams({ country: "fr", change_type: "expiring", item_type: "show",
      catalogs: "netflix.subscription,prime.subscription,disney", include_unknown_dates: "true",
      ...(cursor && { cursor }) });
    const res = await fetch(url, { headers: { "X-API-Key": state.leavingKey } });
    if (res.status === 401 || res.status === 403) throw new Error("Clé « quitte bientôt » refusée. Vérifiez-la dans les réglages.");
    if (res.status === 429) throw new Error("Quota « quitte bientôt » atteint. Réessayez plus tard.");
    if (!res.ok) throw new Error("Le service des départs ne répond pas (erreur " + res.status + ").");
    const data = await res.json();
    for (const c of data.changes || []) {
      const match = /^(movie|tv)\/(\d+)$/.exec(data.shows?.[c.showId]?.tmdbId || "");
      const platform = SERVICES[c.service?.id];
      if (!match || !platform || (c.timestamp && c.timestamp * 1000 < Date.now())) continue;
      const k = match[1] + ":" + match[2];
      const before = items[k];
      if (!before || (c.timestamp || Infinity) < (before.at || Infinity)) items[k] = { at: c.timestamp || null, platform };
    }
    if (!data.hasMore || !data.nextCursor) break;
    cursor = data.nextCursor;
  }
  return items;
}

function loadLeaving() {
  if (!state.leavingKey || Date.now() - state.leaving.date < 24 * 3600 * 1000) return Promise.resolve();
  const key = state.leavingKey;
  leavingRequest ||= fetchLeaving().then(items => {
    if (key !== state.leavingKey) return;
    state.leaving = { date: Date.now(), items };
    save("leaving", state.leaving);
  }).finally(() => { leavingRequest = null; });
  return leavingRequest;
}

function leavingText(k) {
  const l = state.leaving.items[k];
  if (!l || (l.at && l.at * 1000 < Date.now())) return "";
  const when = l.at ? " le " + new Date(l.at * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long" }) : " bientôt";
  return `Quitte ${l.platform}${when}`;
}
const badge = k => leavingText(k) ? h("span", { class: "leaving" }, leavingText(k)) : null;

// Mêmes critères que la recherche TMDB, appliqués ici à une fiche.
function matches(type, d) {
  const { min, excluded, from, to, maxRun } = state.prefs;
  const year = yearOf(d);
  return d.vote_average >= min && !(d.genres || []).some(g => excluded.includes(g.id)) &&
    (!from || year >= from) && (!to || (year && year <= to)) &&
    (type !== "movie" || !maxRun || (d.runtime > 0 && d.runtime <= Number(maxRun))) && ageAllowed(type, d);
}

// Titres sur le départ, du plus urgent au moins urgent.
async function searchLeaving() {
  const generation = state.generation;
  const { type, platforms } = state.prefs;
  if (!state.leavingKey) throw new Error("Ajoutez la clé « quitte bientôt » dans les réglages.");
  await loadLeaving();
  if (!state.pages) {
    state.pages = [];
    state.queue = Object.entries(state.leaving.items)
      .filter(([k, l]) => k.startsWith(type + ":") && platforms.includes(l.platform) && leavingText(k))
      .sort((a, b) => (a[1].at || Infinity) - (b[1].at || Infinity))
      .map(([k]) => Number(k.split(":")[1]));
  }
  const found = [];
  let examined = 0;
  while (state.queue.length && found.length < BATCH && examined < BATCH * 6) {
    const batch = state.queue.slice(0, BATCH - found.length);
    const details = await Promise.all(batch
      .filter(id => !state.hidden[keyOf(type, id)] && !state.later[keyOf(type, id)])
      .map(async id => {
        try { return { ...(await getDetail(type, id)), type }; }
        catch (e) { if (e.status === 404) return null; throw e; }
      }));
    if (generation !== state.generation) break;
    state.queue.splice(0, batch.length);
    examined += batch.length;
    found.push(...details.filter(d => d && matches(type, d)));
  }
  return found;
}

const shuffle = list => list.map(v => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(x => x[1]);

async function search() {
  const generation = state.generation;
  const { type, min, excluded, sort, from, to } = state.prefs;
  const ids = selected().flatMap(p => p.ids);
  if (!ids.length) throw new Error("Choisissez au moins une plateforme.");
  const params = {
    watch_region: "FR",
    with_watch_providers: ids.join("|"),
    with_watch_monetization_types: "flatrate",
    "vote_average.gte": min,
    "vote_count.gte": 200,
    sort_by: sort === "random" ? "popularity.desc" : "vote_average.desc",
  };
  const { maxRun } = state.prefs;
  if (type === "movie" && maxRun) { params["with_runtime.lte"] = maxRun; params["with_runtime.gte"] = 1; }
  if (excluded.length) params.without_genres = excluded.join(",");
  const date = type === "movie" ? "primary_release_date" : "first_air_date";
  if (from) params[date + ".gte"] = from + "-01-01";
  if (to) params[date + ".lte"] = to + "-12-31";

  const free = m => {
    const k = keyOf(type, m.id);
    return !state.hidden[k] && !state.later[k] && !state.shown[k] &&
      !(m.genre_ids || []).some(g => excluded.includes(g));
  };
  const found = [];
  let read = 0, examined = 0;
  while (found.length < BATCH && examined < BATCH * 6 && generation === state.generation) {
    if (!state.queue.length) {
      if ((state.pages && !state.pages.length) || read >= 15) break;
      const page = state.pages ? state.pages[0] : 1;
      const data = await tmdb("/discover/" + type, { ...params, page });
      if (generation !== state.generation) break;
      if (!state.pages) {
        const all = Array.from({ length: Math.min(data.total_pages, 500) }, (_, i) => i + 1);
        state.pages = sort === "random" ? shuffle(all) : all;
        if (state.pages[0] !== page) continue; // au hasard : on commence ailleurs qu'à la page 1
      }
      state.pages.shift();
      read++;
      state.queue = sort === "random" ? shuffle(data.results) : data.results;
      continue;
    }
    const batch = state.queue.slice(0, BATCH - found.length);
    const wanted = batch.filter(free);
    const details = await Promise.all(wanted.map(async m => ({ ...(await getDetail(type, m.id)), type })));
    if (generation !== state.generation) break;
    state.queue.splice(0, batch.length); // retirés seulement une fois chargés, pour ne rien perdre en cas d'erreur
    examined += wanted.length;
    found.push(...details.filter(d => ageAllowed(type, d)));
  }
  return found;
}

// Charge une série de titres et les ajoute à la liste affichée.
async function loadMore() {
  if (state.loading) return;
  const generation = state.generation;
  state.loading = true;
  state.error = "";
  render();
  try {
    const found = await (state.prefs.leaving ? searchLeaving() : search());
    if (generation !== state.generation) return;
    found.forEach(m => { state.shown[keyOf(m.type, m.id)] = true; });
    state.results = [...(state.results || []), ...found];
    if (!found.length) state.error = state.results.length
      ? "Plus d'autres titres avec ces critères."
      : "Aucun titre trouvé. Baissez la note minimale ou élargissez l'âge ou les genres.";
  } catch (e) {
    if (generation !== state.generation) return;
    state.error = e.message;
  }
  state.loading = false;
  render();
}

const snapshot = (type, id, m) => ({ type, id: Number(id), title: titleOf(m), name: titleOf(m),
  poster_path: m.poster_path, vote_average: m.vote_average,
  platforms: m["watch/providers"] ? platformsOf(m) : m.platforms });

const WHY = { no: "pas intéressé", seen: "déjà vu" };

// Range un titre : « no » (pas intéressé), « seen » (déjà vu) ou « later » (ma liste).
function put(where, type, id, m) {
  const k = keyOf(type, id);
  const store = where === "later" ? "later" : "hidden";
  state[store][k] = { ...snapshot(type, id, m), why: where };
  delete state[store === "later" ? "hidden" : "later"][k];
  state.results = state.results?.filter(r => keyOf(r.type, r.id) !== k) ?? null;
  save("hidden", state.hidden);
  save("later", state.later);
}

// Même chose depuis une liste, avec possibilité d'annuler.
function file(why, type, m) {
  const k = keyOf(type, m.id);
  const before = { hidden: state.hidden[k], later: state.later[k], results: state.results };
  put(why, type, m.id, m);
  state.undo = {
    text: titleOf(m) + " : " + WHY[why],
    run: () => {
      for (const store of ["hidden", "later"]) {
        if (before[store]) state[store][k] = before[store]; else delete state[store][k];
        save(store, state[store]);
      }
      state.results = before.results;
      state.undo = null;
      render();
    },
  };
  clearTimeout(file.timer);
  file.timer = setTimeout(() => { state.undo = null; document.querySelector(".toast")?.remove(); }, 5000);
  render();
}

// Glisser une carte : à gauche « pas intéressé », à droite « déjà vu ».
function swipeable(el, onLeft, onRight) {
  const wrap = h("div", { class: "swipe" }, el);
  let x0 = null, y0 = 0, dx = 0, dragged = false;
  const reset = () => { x0 = null; dx = 0; el.style.transform = ""; wrap.removeAttribute("data-dir"); };
  el.setAttribute("draggable", "false");
  el.addEventListener("dragstart", e => e.preventDefault());
  el.addEventListener("pointerdown", e => { x0 = e.clientX; y0 = e.clientY; dx = 0; dragged = false; });
  el.addEventListener("pointermove", e => {
    if (x0 === null) return;
    const x = e.clientX - x0;
    if (!dragged && (Math.abs(x) < 12 || Math.abs(x) < Math.abs(e.clientY - y0))) return;
    if (!dragged) { dragged = true; el.setPointerCapture(e.pointerId); }
    dx = x > 0 && !onRight ? 0 : x;
    el.style.transform = `translateX(${dx}px)`;
    if (dx) wrap.setAttribute("data-dir", dx < 0 ? "left" : "right");
  });
  el.addEventListener("pointerup", () => {
    const d = dx;
    reset();
    if (d < -90) onLeft(); else if (d > 90 && onRight) onRight();
  });
  el.addEventListener("pointercancel", reset);
  el.addEventListener("click", e => { if (dragged) e.preventDefault(); });
  return wrap;
}

function toast() {
  return state.undo && h("div", { class: "toast", role: "status" },
    h("span", {}, state.undo.text), h("button", { onclick: state.undo.run }, "Annuler"));
}

function card(item, extra) {
  const platforms = item["watch/providers"] ? platformsOf(item) : item.platforms;
  return h("a", { class: "card", href: `#/fiche/${item.type}/${item.id}` },
    item.poster_path ? h("img", { src: IMG + item.poster_path, alt: "" }) : h("div", { class: "ph" }),
    h("div", { class: "col" },
      h("strong", {}, titleOf(item)),
      h("span", { class: "muted" }, extra),
      h("span", { class: "score" }, score(item)),
      badge(keyOf(item.type, item.id)),
      logos(platforms)));
}

function footer() {
  return h("footer", {}, "Ce produit utilise l'API TMDB mais n'est ni approuvé ni certifié par TMDB. Disponibilités : JustWatch. Départs : Movie of the Night.");
}

function setPref(change) {
  Object.assign(state.prefs, change);
  save("prefs", state.prefs);
  resetSearch();
  render();
}

// Menu d'années ; si les deux bornes sont inversées, on les remet dans l'ordre.
function yearSelect(key, text) {
  const now = new Date().getFullYear();
  const select = h("select", { onchange: e => {
    const next = { from: state.prefs.from, to: state.prefs.to, [key]: e.target.value };
    if (next.from && next.to && next.from > next.to) [next.from, next.to] = [next.to, next.from];
    setPref(next);
  } }, h("option", { value: "" }, "Toutes"),
    ...Array.from({ length: now - 1919 }, (_, i) => h("option", { value: String(now - i) }, String(now - i))));
  select.value = state.prefs[key] || "";
  return h("label", { class: "year" }, text, select);
}

function filterSummary() {
  const { platforms, ages, excluded } = state.prefs;
  const who = platforms.length === PLATFORMS.length ? "toutes les plateformes" : platforms.join(", ") || "aucune plateforme";
  const age = ages.length ? "âge : " + AGES.filter(([v]) => ages.includes(v)).map(([v, t]) => v === "0" ? t.toLowerCase() : v).join(", ") : "tous âges";
  const { from, to } = state.prefs;
  const years = from && to ? `${from} à ${to}` : from ? `depuis ${from}` : to ? `jusqu'à ${to}` : "toutes années";
  const run = state.prefs.type === "movie" && state.prefs.maxRun
    ? [{ 90: "1 h 30", 120: "2 h", 150: "2 h 30" }[state.prefs.maxRun] + " max"] : [];
  return [who, ...run, years, age, excluded.length ? `${excluded.length} genre(s) masqué(s)` : "tous genres"].join(", ");
}

function home() {
  const p = state.prefs;
  // La liste se remplit toute seule à l'ouverture et après un changement de filtre.
  if (!state.results && !state.loading && !state.error) queueMicrotask(loadMore);
  const results = state.results || [];
  const flip = (list, v) => list.includes(v) ? list.filter(x => x !== v) : [...list, v];
  queueMicrotask(() => loadGenres(p.type));
  const list = h("div", { class: "col" }, ...results.map(m => swipeable(
    card(m, yearOf(m)),
    () => file("no", m.type, m), () => file("seen", m.type, m))));
  const label = h("span", {}, `Note minimale : ${p.min} / 10`);
  const toggle = (name, on) => setPref({ platforms: on ? p.platforms.filter(n => n !== name) : [...p.platforms, name] });
  return [
    h("h1", {}, "Ce soir, on regarde quoi ?"),
    h("div", { class: "row" }, ...[["movie", "Films"], ["tv", "Séries"]].map(([t, text]) =>
      h("button", { "aria-pressed": String(p.type === t), onclick: () => setPref({ type: t }) }, text))),
    h("label", { class: "col" }, label,
      h("input", { type: "range", min: 5, max: 9, step: 0.5, value: p.min,
        oninput: e => { label.textContent = `Note minimale : ${e.target.value} / 10`; },
        onchange: e => setPref({ min: Number(e.target.value) }) })),
    h("div", { class: "row", role: "group", "aria-label": "Ordre" },
      ...[["note", "Meilleures notes"], ["random", "Au hasard"]].map(([v, text]) =>
        h("button", { "aria-pressed": String(!p.leaving && p.sort === v), onclick: () => setPref({ sort: v, leaving: false }) }, text))),
    h("button", { "aria-pressed": String(!!p.leaving), onclick: () => setPref({ leaving: !p.leaving }) }, "Quitte bientôt"),
    h("details", { class: "more", open: state.moreFilters ? "" : null,
      ontoggle: ev => { state.moreFilters = ev.target.open; } },
      h("summary", {}, "Plus de filtres · " + filterSummary()),
      h("div", { class: "col" },
    h("div", { class: "row" }, ...PLATFORMS.map(({ name }) => {
      const on = p.platforms.includes(name);
      return h("button", { "aria-pressed": String(on), onclick: () => toggle(name, on) }, name);
    })),
    ...(p.type === "movie" ? [h("span", {}, "Durée maximale"),
      h("div", { class: "chips", role: "group", "aria-label": "Durée maximale" },
        ...[["", "Toutes"], ["90", "1 h 30"], ["120", "2 h"], ["150", "2 h 30"]].map(([v, text]) =>
          h("button", { "aria-pressed": String((p.maxRun || "") === v), onclick: () => setPref({ maxRun: v }) }, text)))] : []),
    h("span", {}, "Année de sortie"),
    h("div", { class: "row" }, yearSelect("from", "De"), yearSelect("to", "À")),
    h("span", {}, "Âge conseillé"),
    h("div", { class: "chips", role: "group", "aria-label": "Âge conseillé" },
      ...AGES.map(([v, text]) => h("button", { "aria-pressed": String(p.ages.includes(v)),
        onclick: () => setPref({ ages: flip(p.ages, v) }) }, text))),
    h("span", {}, "Genres"),
    h("div", { class: "chips", role: "group", "aria-label": "Genres" },
      ...(state.genres[p.type] || []).map(g => h("button", { "aria-pressed": String(!p.excluded.includes(g.id)),
        onclick: () => setPref({ excluded: flip(p.excluded, g.id) }) }, g.name))),
      )),
    h("span", { class: "muted" }, "Glissez à gauche : pas intéressé. À droite : déjà vu."),
    list,
    state.error ? h("p", { role: "status" }, state.error) : null,
    state.loading ? h("p", { class: "muted", role: "status" }, "Recherche…")
      : h("button", { class: "primary", onclick: loadMore }, state.error ? "Réessayer" : "Voir plus"),
    h("div", { class: "row" },
      h("a", { class: "btn", href: "#/liste" }, "Ma liste"),
      h("a", { class: "btn", href: "#/masques" }, "Masqués"),
      h("a", { class: "btn", href: "#/reglages" }, "Réglages")),
    footer(),
    toast(),
  ];
}

// Identifiant AlloCiné lu dans Wikidata (P1265 : films, P1267 : séries).
async function allocineUrl(type, detail) {
  const fallback = "https://www.allocine.fr/rechercher/?q=" + encodeURIComponent(titleOf(detail));
  const qid = detail.external_ids?.wikidata_id;
  if (!qid) return fallback;
  const prop = type === "movie" ? "P1265" : "P1267";
  try {
    const url = "https://www.wikidata.org/w/api.php?" +
      new URLSearchParams({ action: "wbgetclaims", entity: qid, property: prop, format: "json", origin: "*" });
    const data = await (await fetch(url)).json();
    const id = data.claims?.[prop]?.[0]?.mainsnak?.datavalue?.value;
    if (!/^\d+$/.test(id)) return fallback;
    return type === "movie"
      ? `https://www.allocine.fr/film/fichefilm_gen_cfilm=${id}.html`
      : `https://www.allocine.fr/series/ficheserie_gen_cserie=${id}.html`;
  } catch { return fallback; }
}

// Le bouton mène d'abord à la recherche AlloCiné, puis à la fiche exacte dès qu'elle est connue.
function allocineLink(type, d) {
  const link = h("a", { class: "btn primary", target: "_blank", rel: "noopener",
    href: "https://www.allocine.fr/rechercher/?q=" + encodeURIComponent(titleOf(d)) }, "Voir sur AlloCiné");
  allocineUrl(type, d).then(url => { link.href = url; });
  return link;
}

async function fiche(type, id) {
  const d = await getDetail(type, id);
  const k = keyOf(type, id);
  const minutes = type === "movie" ? d.runtime : null;
  const length = minutes ? `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`
    : d.number_of_seasons ? `${d.number_of_seasons} saison(s)` : "";
  const where = platformsOf(d);
  const age = ageOf(type, d);
  const meta = [d.genres?.map(g => g.name).join(", "), length,
    age === null ? "" : age === 0 ? "tous publics" : `${age} ans et plus`,
    where.length ? "sur " + where.map(p => p.name).join(", ") : "plus inclus dans vos abonnements"].filter(Boolean).join(" · ");
  const note = h("input", { type: "text", inputmode: "decimal", placeholder: "ex. 3,9", value: state.notes[k] || "", size: 6,
    onchange: e => {
      const v = e.target.value.trim().replace(".", ",");
      const n = Number(v.replace(",", "."));
      if (v && n >= 0 && n <= 5) state.notes[k] = v; else delete state.notes[k];
      e.target.value = state.notes[k] || "";
      save("notes", state.notes);
    } });
  const current = state.later[k] ? "later" : state.hidden[k] ? state.hidden[k].why || "seen" : "";
  const flag = (where, text) => h("button", { "aria-pressed": String(current === where),
    onclick: () => {
      if (current === where) {
        const store = where === "later" ? "later" : "hidden";
        delete state[store][k];
        save(store, state[store]);
        resetSearch();
      } else put(where, type, id, d);
      render();
    } }, current === where ? text + " ✓" : text);
  return [
    h("a", { class: "btn", href: "#/" }, "← Retour"),
    d.poster_path ? h("img", { class: "poster", src: IMG + d.poster_path, alt: "" }) : null,
    h("h1", {}, titleOf(d)),
    h("span", { class: "muted" }, meta),
    logos(where),
    badge(k),
    h("p", {}, d.overview || "Pas de résumé en français."),
    h("div", { class: "box" },
      h("span", { class: "score" }, score(d)),
      allocineLink(type, d),
      h("label", { class: "row" }, h("span", {}, "Ma note AlloCiné (sur 5)"), note)),
    flag("later", "À voir plus tard"),
    h("div", { class: "row" }, flag("no", "Pas intéressé"), flag("seen", "Déjà vu")),
    footer(),
  ];
}

async function completePlatforms() {
  const missing = Object.values(state.later).filter(m => !m.platforms);
  if (!missing.length) return;
  await Promise.all(missing.map(async m => {
    try { m.platforms = platformsOf(await getDetail(m.type, m.id)); } catch { m.platforms = []; }
  }));
  save("later", state.later);
  render();
}

function liste() {
  const items = Object.entries(state.later);
  queueMicrotask(completePlatforms);
  return [
    h("a", { class: "btn", href: "#/" }, "← Retour"),
    h("h1", {}, "À voir plus tard"),
    ...(items.length ? items.map(([k, m]) => swipeable(
        card(m, state.notes[k] ? `AlloCiné ${state.notes[k]} (saisie)` : "AlloCiné à vérifier"),
        () => file("no", m.type, m), () => file("seen", m.type, m)))
      : [h("p", {}, "Votre liste est vide.")]),
    items.length ? h("span", { class: "muted" }, "Glissez à gauche : pas intéressé. À droite : déjà vu.") : null,
    toast(),
  ];
}

function masques() {
  const items = Object.entries(state.hidden).reverse();
  return [
    h("a", { class: "btn", href: "#/" }, "← Retour"),
    h("h1", {}, "Masqués"),
    ...(items.length ? items.map(([k, m]) => h("div", { class: "col" },
      card(m, WHY[m.why || "seen"]),
      h("button", { "aria-label": "Rétablir " + titleOf(m), onclick: () => {
        delete state.hidden[k];
        save("hidden", state.hidden);
        resetSearch();
        render();
      } }, "Rétablir")))
      : [h("p", {}, "Aucun titre masqué.")]),
    footer(),
  ];
}

function reglages() {
  const input = h("input", { type: "password", value: state.apiKey, autocomplete: "off", "aria-label": "Clé TMDB" });
  return [
    state.apiKey ? h("a", { class: "btn", href: "#/" }, "← Retour") : null,
    h("h1", {}, "Réglages"),
    h("p", {}, "Collez votre clé d'API TMDB. Elle reste sur ce téléphone et n'est envoyée qu'à TMDB."),
    input,
    h("button", { class: "primary", onclick: () => {
      state.apiKey = input.value.trim();
      save("apiKey", state.apiKey);
      resetSearch();
      if (state.apiKey) location.hash = "#/";
    } }, "Enregistrer"),
    ...(state.apiKey ? [leavingSettings(), backupSettings()] : []),
    state.message ? h("p", { role: "status" }, state.message) : null,
    footer(),
  ];
}

function leavingSettings() {
  const input = h("input", { type: "password", value: state.leavingKey, autocomplete: "off", "aria-label": "Clé quitte bientôt" });
  return h("div", { class: "box" },
    h("strong", {}, "Quitte bientôt (facultatif)"),
    h("span", { class: "muted" }, "Clé gratuite de Streaming Availability. Elle reste sur ce téléphone et n'est envoyée qu'à ce service."),
    h("a", { href: "https://developers.movieofthenight.com/", target: "_blank", rel: "noopener" }, "Créer la clé"),
    input,
    h("button", { onclick: async () => {
      state.leavingKey = input.value.trim();
      save("leavingKey", state.leavingKey);
      state.leaving = { date: 0, items: {} };
      save("leaving", state.leaving);
      resetSearch();
      state.message = state.leavingKey ? "Vérification de la clé…" : "Clé effacée.";
      render();
      if (!state.leavingKey) return;
      try {
        await loadLeaving();
        state.message = `Clé acceptée : ${Object.keys(state.leaving.items).length} départ(s) annoncé(s).`;
      } catch (e) {
        state.message = e instanceof TypeError ? "Impossible de joindre le service des départs." : e.message;
      }
      render();
    } }, "Enregistrer cette clé"));
}

// Sauvegarde dans un fichier ; les clés n'y sont jamais écrites.
function exportData() {
  const data = { app: "mon-film-du-soir", hidden: state.hidden, later: state.later, notes: state.notes, prefs: state.prefs };
  const link = h("a", { download: `mon-film-du-soir-${new Date().toISOString().slice(0, 10)}.json`,
    href: URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" })) });
  document.body.append(link);
  link.click();
  link.remove();
}

async function importData(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { data = null; }
  if (data?.app !== "mon-film-du-soir") throw new Error("Ce fichier n'est pas une sauvegarde de l'appli.");
  const valid = m => m && (m.type === "movie" || m.type === "tv") && Number.isInteger(m.id) && typeof m.title === "string";
  for (const name of ["hidden", "later"]) {
    for (const m of Object.values(data[name] || {}).filter(valid)) {
      const k = keyOf(m.type, m.id);
      delete state[name === "later" ? "hidden" : "later"][k];
      state[name][k] = { ...m, vote_average: Number(m.vote_average) || 0, platforms: Array.isArray(m.platforms) ? m.platforms : undefined };
    }
    save(name, state[name]);
  }
  save("hidden", state.hidden);
  for (const [k, v] of Object.entries(data.notes || {})) if (typeof v === "string") state.notes[k] = v;
  save("notes", state.notes);
  const list = v => Array.isArray(v);
  if (list(data.prefs?.platforms) && list(data.prefs.ages) && list(data.prefs.excluded)) {
    Object.assign(state.prefs, data.prefs);
    save("prefs", state.prefs);
  }
  resetSearch();
}

function backupSettings() {
  const picker = h("input", { type: "file", accept: ".json,application/json", "aria-label": "Fichier de sauvegarde",
    onchange: async e => {
      const file = e.target.files[0];
      if (!file) return;
      try { await importData(file); state.message = "Sauvegarde restaurée."; }
      catch (err) { state.message = err.message; }
      render();
    } });
  return h("div", { class: "box" },
    h("strong", {}, "Mes listes"),
    h("span", { class: "muted" }, "Liste, titres masqués, notes et filtres. Les clés ne sont pas enregistrées dans le fichier."),
    h("button", { onclick: exportData }, "Sauvegarder dans un fichier"),
    h("span", {}, "Restaurer une sauvegarde :"),
    picker);
}

let turn = 0;
async function render() {
  const mine = ++turn;
  const [, page, type, id] = location.hash.split("/");
  let nodes;
  if (page === "fiche" && !app.querySelector(".box"))
    app.replaceChildren(h("a", { class: "btn", href: "#/" }, "← Retour"), h("p", { class: "muted" }, "Chargement…"));
  try {
    if (!state.apiKey || page === "reglages") nodes = reglages();
    else if (page === "liste") nodes = liste();
    else if (page === "masques") nodes = masques();
    else if (page === "fiche" && (type === "movie" || type === "tv") && /^\d+$/.test(id)) nodes = await fiche(type, id);
    else nodes = home();
  } catch (e) {
    nodes = [h("a", { class: "btn", href: "#/" }, "← Retour"), h("p", {}, e.message)];
  }
  if (mine === turn) app.replaceChildren(...nodes.filter(Boolean));
}
// Retrouve la position dans la liste au retour d'une fiche.
addEventListener("hashchange", async e => {
  state.message = "";
  const isHome = url => ["", "#/"].includes(new URL(url).hash);
  if (isHome(e.oldURL)) state.homeScroll = scrollY;
  await render();
  scrollTo(0, isHome(e.newURL) ? state.homeScroll : 0);
});
render();
loadLeaving().then(() => { if (!location.hash.startsWith("#/reglages")) render(); }).catch(() => {});
