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
  prefs: load("prefs", { type: "movie", platforms: PLATFORMS.map(p => p.name), min: 7, ages: [], excluded: [16] }),
  hidden: load("hidden", {}),
  later: load("later", {}),
  notes: load("notes", {}),
  results: null,
  shown: {},
  loading: false,
  error: "",
  generation: 0,
  homeScroll: 0,
  moreFilters: false,
  genres: {},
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
  if (!res.ok) throw new Error("TMDB ne répond pas (erreur " + res.status + ").");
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

async function search() {
  const { type, min } = state.prefs;
  const ids = selected().flatMap(p => p.ids);
  if (!ids.length) throw new Error("Choisissez au moins une plateforme.");
  const params = {
    watch_region: "FR",
    with_watch_providers: ids.join("|"),
    with_watch_monetization_types: "flatrate",
    "vote_average.gte": min,
    "vote_count.gte": 200,
    sort_by: "popularity.desc",
  };
  const excluded = state.prefs.excluded;
  if (excluded.length) params.without_genres = excluded.join(",");
  const first = await tmdb("/discover/" + type, params);
  const pages = Math.min(first.total_pages, 500);
  const free = m => {
    const k = keyOf(type, m.id);
    return !state.hidden[k] && !state.later[k] && !state.shown[k] &&
      !(m.genre_ids || []).some(g => excluded.includes(g));
  };
  const pool = new Map();
  // Pages tirées au hasard, jusqu'à avoir assez de titres encore jamais proposés.
  const order = Array.from({ length: pages }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
  for (const page of order.slice(0, 8)) {
    const data = page === 1 ? first : await tmdb("/discover/" + type, { ...params, page });
    data.results.filter(free).forEach(m => pool.set(m.id, m));
    // Avec un filtre d'âge, une partie des titres sera écartée : il en faut davantage.
    if (pool.size >= (state.prefs.ages.length ? BATCH * 6 : BATCH)) break;
  }
  const candidates = [...pool.values()].sort(() => Math.random() - 0.5).slice(0, BATCH * 6);
  const found = [];
  for (let i = 0; i < candidates.length && found.length < BATCH; i += BATCH) {
    const details = await Promise.all(candidates.slice(i, i + BATCH)
      .map(async m => ({ ...(await getDetail(type, m.id)), type })));
    found.push(...details.filter(d => ageAllowed(type, d)));
  }
  return found.slice(0, BATCH);
}

// Charge une série de titres et les ajoute à la liste affichée.
async function loadMore() {
  if (state.loading) return;
  const generation = state.generation;
  state.loading = true;
  state.error = "";
  render();
  try {
    const found = await search();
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

// Range un titre dans « déjà vu » (hidden) ou « à voir » (later), avec possibilité d'annuler.
function file(store, type, m) {
  const k = keyOf(type, m.id);
  const before = { hidden: state.hidden[k], later: state.later[k], results: state.results };
  state[store][k] = snapshot(type, m.id, m);
  if (store === "hidden") delete state.later[k];
  state.results = state.results?.filter(r => keyOf(r.type, r.id) !== k) ?? null;
  save("hidden", state.hidden);
  save("later", state.later);
  state.undo = {
    text: titleOf(m) + (store === "hidden" ? " : déjà vu" : " : ajouté à ma liste"),
    run: () => {
      for (const s of ["hidden", "later"]) {
        if (before[s]) state[s][k] = before[s]; else delete state[s][k];
        save(s, state[s]);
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

// Glisser une carte : à gauche « déjà vu », à droite « ma liste ».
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
      logos(platforms)));
}

function footer() {
  return h("footer", {}, "Ce produit utilise l'API TMDB mais n'est ni approuvé ni certifié par TMDB. Disponibilités : JustWatch.");
}

function setPref(change) {
  Object.assign(state.prefs, change);
  save("prefs", state.prefs);
  state.results = null;
  state.shown = {};
  state.error = "";
  state.loading = false;
  state.generation++;
  render();
}

function filterSummary() {
  const { platforms, ages, excluded } = state.prefs;
  const who = platforms.length === PLATFORMS.length ? "toutes les plateformes" : platforms.join(", ") || "aucune plateforme";
  const age = ages.length ? "âge : " + AGES.filter(([v]) => ages.includes(v)).map(([v, t]) => v === "0" ? t.toLowerCase() : v).join(", ") : "tous âges";
  return [who, age, excluded.length ? `${excluded.length} genre(s) masqué(s)` : "tous genres"].join(", ");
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
    () => file("hidden", m.type, m), () => file("later", m.type, m))));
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
    h("details", { class: "more", open: state.moreFilters ? "" : null,
      ontoggle: ev => { state.moreFilters = ev.target.open; } },
      h("summary", {}, "Plus de filtres · " + filterSummary()),
      h("div", { class: "col" },
    h("div", { class: "row" }, ...PLATFORMS.map(({ name }) => {
      const on = p.platforms.includes(name);
      return h("button", { "aria-pressed": String(on), onclick: () => toggle(name, on) }, name);
    })),
    h("span", {}, "Âge conseillé"),
    h("div", { class: "chips", role: "group", "aria-label": "Âge conseillé" },
      ...AGES.map(([v, text]) => h("button", { "aria-pressed": String(p.ages.includes(v)),
        onclick: () => setPref({ ages: flip(p.ages, v) }) }, text))),
    h("span", {}, "Genres"),
    h("div", { class: "chips", role: "group", "aria-label": "Genres" },
      ...(state.genres[p.type] || []).map(g => h("button", { "aria-pressed": String(!p.excluded.includes(g.id)),
        onclick: () => setPref({ excluded: flip(p.excluded, g.id) }) }, g.name))),
      )),
    h("span", { class: "muted" }, "Glissez à gauche : déjà vu. À droite : ma liste."),
    list,
    state.error ? h("p", { role: "status" }, state.error) : null,
    state.loading ? h("p", { class: "muted", role: "status" }, "Recherche…")
      : h("button", { class: "primary", onclick: loadMore }, state.error ? "Réessayer" : "Voir plus"),
    h("div", { class: "row" },
      h("a", { class: "btn", href: "#/liste" }, "Ma liste"),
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
  const flag = (store, name, textOn, textOff, cls) => h("button", { class: cls, "aria-pressed": String(!!state[store][k]),
    onclick: () => {
      if (state[store][k]) delete state[store][k];
      else {
        state[store][k] = snapshot(type, id, d);
        state.results = state.results?.filter(m => keyOf(m.type, m.id) !== k) ?? null;
      }
      save(name, state[store]);
      render();
    } }, state[store][k] ? textOn : textOff);
  return [
    h("a", { class: "btn", href: "#/" }, "← Retour"),
    d.poster_path ? h("img", { class: "poster", src: IMG + d.poster_path, alt: "" }) : null,
    h("h1", {}, titleOf(d)),
    h("span", { class: "muted" }, meta),
    logos(where),
    h("p", {}, d.overview || "Pas de résumé en français."),
    h("div", { class: "box" },
      h("span", { class: "score" }, score(d)),
      allocineLink(type, d),
      h("label", { class: "row" }, h("span", {}, "Ma note AlloCiné (sur 5)"), note)),
    h("div", { class: "row" },
      flag("hidden", "hidden", "Masqué (annuler)", "Déjà vu"),
      flag("later", "later", "Dans ma liste ✓", "À voir plus tard")),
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
        () => file("hidden", m.type, m)))
      : [h("p", {}, "Votre liste est vide.")]),
    items.length ? h("span", { class: "muted" }, "Glissez à gauche une fois le titre vu.") : null,
    toast(),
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
      state.results = null;
      state.error = "";
      state.loading = false;
      state.generation++;
      if (state.apiKey) location.hash = "#/";
    } }, "Enregistrer"),
    footer(),
  ];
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
    else if (page === "fiche" && (type === "movie" || type === "tv") && /^\d+$/.test(id)) nodes = await fiche(type, id);
    else nodes = home();
  } catch (e) {
    nodes = [h("a", { class: "btn", href: "#/" }, "← Retour"), h("p", {}, e.message)];
  }
  if (mine === turn) app.replaceChildren(...nodes.filter(Boolean));
}
// Retrouve la position dans la liste au retour d'une fiche.
addEventListener("hashchange", async e => {
  const isHome = url => ["", "#/"].includes(new URL(url).hash);
  if (isHome(e.oldURL)) state.homeScroll = scrollY;
  await render();
  scrollTo(0, isHome(e.newURL) ? state.homeScroll : 0);
});
render();
