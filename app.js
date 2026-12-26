"use strict";
const API = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p/w342";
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
  prefs: load("prefs", { type: "movie", platforms: PLATFORMS.map(p => p.name), min: 7 }),
  hidden: load("hidden", {}),
  later: load("later", {}),
  notes: load("notes", {}),
  results: null,
  shown: {},
};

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
  return selected().filter(p => flat.some(f => p.ids.includes(f.provider_id))).map(p => p.name);
}
const getDetail = (type, id) =>
  tmdb(`/${type}/${id}`, { append_to_response: "watch/providers,external_ids" });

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
  const first = await tmdb("/discover/" + type, params);
  const pages = Math.min(first.total_pages, 500);
  const free = m => !state.hidden[keyOf(type, m.id)] && !state.shown[keyOf(type, m.id)];
  let pool = [];
  // Pages tirées au hasard, jusqu'à avoir trois titres encore jamais proposés.
  const order = Array.from({ length: pages }, (_, i) => i + 1).sort(() => Math.random() - 0.5);
  for (const page of order.slice(0, 8)) {
    const data = page === 1 ? first : await tmdb("/discover/" + type, { ...params, page });
    pool = pool.concat(data.results.filter(free));
    if (pool.length >= 3) break;
  }
  if (!pool.length && Object.keys(state.shown).length) { state.shown = {}; return search(); }
  const picks = pool.sort(() => Math.random() - 0.5).slice(0, 3);
  picks.forEach(m => { state.shown[keyOf(type, m.id)] = true; });
  return Promise.all(picks.map(async m => ({ type, ...(await getDetail(type, m.id)) })));
}

function card(item, extra) {
  return h("a", { class: "card", href: `#/fiche/${item.type}/${item.id}` },
    item.poster_path ? h("img", { src: IMG + item.poster_path, alt: "" }) : h("div", { class: "ph" }),
    h("div", { class: "col" },
      h("strong", {}, titleOf(item)),
      h("span", { class: "muted" }, extra),
      h("span", { class: "score" }, score(item))));
}

function footer() {
  return h("footer", {}, "Ce produit utilise l'API TMDB mais n'est ni approuvé ni certifié par TMDB. Disponibilités : JustWatch.");
}

function setPref(change) {
  Object.assign(state.prefs, change);
  save("prefs", state.prefs);
  state.results = null;
  state.shown = {};
  render();
}

function home() {
  const p = state.prefs;
  const list = h("div", { class: "col", "aria-live": "polite" });
  const run = async () => {
    list.replaceChildren(h("p", { class: "muted" }, "Recherche…"));
    try { state.results = await search(); render(); }
    catch (e) { list.replaceChildren(h("p", {}, e.message)); }
  };
  if (state.results) {
    const cards = state.results.map(m => card(m, [yearOf(m), platformsOf(m).join(", ")].filter(Boolean).join(" · ")));
    list.append(...(cards.length ? cards : [h("p", {}, "Aucun titre trouvé. Baissez la note minimale.")]));
  }
  const label = h("span", {}, `Note minimale : ${p.min} / 10`);
  const toggle = (name, on) => setPref({ platforms: on ? p.platforms.filter(n => n !== name) : [...p.platforms, name] });
  return [
    h("h1", {}, "Ce soir, on regarde quoi ?"),
    h("div", { class: "row" }, ...[["movie", "Films"], ["tv", "Séries"]].map(([t, text]) =>
      h("button", { "aria-pressed": String(p.type === t), onclick: () => setPref({ type: t }) }, text))),
    h("div", { class: "row" }, ...PLATFORMS.map(({ name }) => {
      const on = p.platforms.includes(name);
      return h("button", { "aria-pressed": String(on), onclick: () => toggle(name, on) }, name);
    })),
    h("label", { class: "col" }, label,
      h("input", { type: "range", min: 5, max: 9, step: 0.5, value: p.min,
        oninput: e => { label.textContent = `Note minimale : ${e.target.value} / 10`; },
        onchange: e => setPref({ min: Number(e.target.value) }) })),
    list,
    h("button", { class: "primary", onclick: run }, state.results ? "3 autres idées" : "Trouver 3 idées"),
    h("div", { class: "row" },
      h("a", { class: "btn", href: "#/liste" }, "Ma liste"),
      h("a", { class: "btn", href: "#/reglages" }, "Réglages")),
    footer(),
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

async function fiche(type, id) {
  const d = await getDetail(type, id);
  const k = keyOf(type, id);
  const minutes = type === "movie" ? d.runtime : null;
  const length = minutes ? `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`
    : d.number_of_seasons ? `${d.number_of_seasons} saison(s)` : "";
  const where = platformsOf(d);
  const meta = [d.genres?.map(g => g.name).join(", "), length,
    where.length ? "sur " + where.join(", ") : "plus inclus dans vos abonnements"].filter(Boolean).join(" · ");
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
      else state[store][k] = { type, id: Number(id), title: titleOf(d), name: titleOf(d),
        poster_path: d.poster_path, vote_average: d.vote_average };
      save(name, state[store]);
      if (store === "hidden") state.results = state.results?.filter(m => keyOf(m.type, m.id) !== k) ?? null;
      render();
    } }, state[store][k] ? textOn : textOff);
  return [
    h("a", { class: "btn", href: "#/" }, "← Retour"),
    d.poster_path ? h("img", { class: "poster", src: IMG + d.poster_path, alt: "" }) : null,
    h("h1", {}, titleOf(d)),
    h("span", { class: "muted" }, meta),
    h("p", {}, d.overview || "Pas de résumé en français."),
    h("div", { class: "box" },
      h("span", { class: "score" }, score(d)),
      h("a", { class: "btn primary", href: await allocineUrl(type, d), target: "_blank", rel: "noopener" }, "Voir sur AlloCiné"),
      h("label", { class: "row" }, h("span", {}, "Ma note AlloCiné (sur 5)"), note)),
    h("div", { class: "row" },
      flag("hidden", "hidden", "Masqué (annuler)", "Déjà vu"),
      flag("later", "later", "Dans ma liste ✓", "À voir plus tard")),
    footer(),
  ];
}

function liste() {
  const items = Object.entries(state.later);
  return [
    h("a", { class: "btn", href: "#/" }, "← Retour"),
    h("h1", {}, "À voir plus tard"),
    ...(items.length ? items.map(([k, m]) => card(m, state.notes[k] ? `AlloCiné ${state.notes[k]} (saisie)` : "AlloCiné à vérifier"))
      : [h("p", {}, "Votre liste est vide.")]),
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
addEventListener("hashchange", () => { render(); scrollTo(0, 0); });
render();
