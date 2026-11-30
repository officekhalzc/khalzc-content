// Builds calendars/month-data-YYYY-MM.json (v1 feed, see the app's
// month_data_repository.dart) from the shul DB's public.calendar_days, and
// points manifest.json's month_data at the newest published month.
//
// Why: app installs up to 1.3.1 read minyan times ONLY from this repo. Since
// the office moved the calendar into the DB, nothing published here, so the
// installed app fell back to its built-in summer schedule.
//
// What old installs do (so this file serves them):
//  - fetch manifest.month_data.file AND always probe this month's file;
//    every 3 h from the 25th to the 5th, else every 24 h.
//  - a day present in a file IS that day's schedule (empty = nothing shown).
//  - a time is used only if it reads "h:mm am|pm"; anything else is dropped.
//    So every time is normalized here; text times ("10 min before shkia")
//    are computed from sea-level sunset at the shul, like the app does.
//  - zmanim are parsed but not shown (the app computes its own); filled anyway.
//
// Env: SUPABASE_URL, SUPABASE_ANON_KEY (the public key the app ships).
// Optional: TODAY=YYYY-MM-DD (testing), DRY=1 (print, don't write).
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { GeoLocation, Zmanim } from "@hebcal/core";

const TZ = "America/Chicago";
const GEO = new GeoLocation("Khal Zidichov Chodorov", 41.995, -87.7, 0, TZ); // = app LocationService
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sha"];
// Calendar rows that are not minyanim (CalendarEditorView label list).
const NOT_MINYAN = /^(candle lighting|hadlakas neiros|mishna torah|shofar|tehillim)$/i;
const SHACHARIS_LABEL = /^(|shacharis|שחרית)$/i;

const env = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};

// ---------- time helpers (all output "h:mmam"/"h:mmpm", Chicago time) ----------
const pad = (n) => String(n).padStart(2, "0");
function fmt(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, hour: "numeric", minute: "2-digit", hour12: true,
  }).formatToParts(date);
  const h = parts.find((p) => p.type === "hour").value;
  const m = parts.find((p) => p.type === "minute").value;
  const ap = parts.find((p) => p.type === "dayPeriod").value.toLowerCase().replace(/\./g, "");
  return `${h}:${m}${ap}`;
}
function zmanim(ymd) {
  const [y, mo, d] = ymd.split("-").map(Number);
  const z = new Zmanim(GEO, new Date(y, mo - 1, d, 12), false);
  const shkia = z.seaLevelSunset();
  const add = (dt, min) => new Date(dt.getTime() + min * 60000);
  return {
    shkia,
    out: {
      shkia: fmt(shkia),
      candleLighting: fmt(add(shkia, -18)),
      plag: fmt(z.plagHaMincha()),
      shemaGRA: fmt(z.sofZmanShma()),
      rabbeinuTam: fmt(add(shkia, 72)),
    },
  };
}
/** A stored time value → list of "h:mmam|pm". Handles lists that print the
 *  am/pm once at the end ("12:30, 1:30pm"). Unreadable parts are logged. */
function normalizeAll(raw, section, shkia) {
  const parts = String(raw ?? "").split(/\s*[,·]\s*/).filter(Boolean);
  if (parts.length < 2) { const one = normalize(raw, section, shkia); return one ? [one] : []; }
  const marker = (parts.at(-1).match(/([ap])\.?\s*m\.?\s*$/i) || [])[1];
  return parts
    .map((p) => (marker && /^\d{1,2}:\d{2}$/.test(p.trim()) ? `${p.trim()}${marker}m` : p))
    .map((p) => normalize(p, section, shkia))
    .filter(Boolean);
}

/** One stored time → "h:mmam|pm", or null (logged) when it can't be read. */
function normalize(raw, section, shkia) {
  const t = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!t) return null;
  let m = t.match(/^(\d{1,2}):(\d{2})\s*([ap])\.?\s*m?\.?$/);
  if (m) return `${+m[1]}:${m[2]}${m[3]}m`;
  m = t.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/); // bare, 24 h, or SQL "16:18:00"
  if (m) {
    let h = +m[1];
    const min = m[2];
    if (h >= 13 && h <= 23) return `${h - 12}:${min}pm`; // 24h clock
    if (h === 0) return `12:${min}am`;
    // bare 12h clock: Shacharis is morning; Mincha/Maariv afternoon/evening.
    const pm = section === "shacharis" ? h === 12 : true;
    return `${h}:${min}${pm ? "pm" : "am"}`;
  }
  // Relative to shkia: "shkia", "at shkia", "10 min before shkia", "after shkia".
  const s = t.replace(/shkiah|sunset|shekia/g, "shkia");
  if (/^(at )?shkia$/.test(s) || /^after shkia$/.test(s)) return fmt(shkia);
  m = s.match(/^(\d+) ?(?:min|mins|minutes?)\.? (before|after) shkia$/);
  if (m) return fmt(new Date(shkia.getTime() + (m[2] === "before" ? -1 : 1) * +m[1] * 60000));
  console.warn(`  skipped unreadable time "${raw}" (${section})`);
  return null;
}

// ---------- DB → v1 day ----------
function toDay(row) {
  const date = row.greg_date;
  const { shkia, out: z } = zmanim(date);
  const [y, mo, d] = date.split("-").map(Number);
  const dow = DOW[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
  const shacharis = [];
  const groups = { mincha: [], maariv: [] };
  for (const e of Array.isArray(row.times) ? row.times : []) {
    const section = String(e?.section ?? "").toLowerCase();
    let label = String(e?.label ?? "").trim().replace(/^early\s+(?=mincha\b)/i, "");
    if (NOT_MINYAN.test(label)) continue;
    if (!["shacharis", "mincha", "maariv"].includes(section)) continue; // e.g. "note"
    const times = normalizeAll(e?.time, section, shkia);
    if (!times.length) continue;
    if (section === "shacharis") {
      if (SHACHARIS_LABEL.test(label)) shacharis.push(...times);
      // else Selichos / Tekias Shofar: not a Shacharis minyan, not listed
      continue;
    }
    const list = groups[section];
    const g = list.find((x) => x.label === label);
    if (g) g.times.push(...times);
    else list.push({ label, times });
  }
  if (row.candle) z.candleLighting = normalize(row.candle, "mincha", shkia) ?? z.candleLighting;
  return { date, dow, roshChodesh: row.is_rch === true, shacharis, mincha: groups.mincha, maariv: groups.maariv, zmanim: z };
}

async function fetchMonth(ym) {
  const [y, m] = ym.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  // By greg_date range, NOT heb_year/heb_month (some rows have no Hebrew date).
  const url = `${env("SUPABASE_URL")}/rest/v1/calendar_days?select=greg_date,is_rch,candle,times` +
    `&greg_date=gte.${ym}-01&greg_date=lte.${ym}-${pad(last)}&order=greg_date.asc`;
  const key = env("SUPABASE_ANON_KEY");
  const res = await fetch(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`calendar_days ${ym}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

const ymOf = (y, m) => `${y}-${pad(m)}`;
function chicagoToday() {
  if (process.env.TODAY) return process.env.TODAY;
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date()); // YYYY-MM-DD
}

async function writeIfChanged(path, text) {
  const old = await readFile(path, "utf8").catch(() => null);
  if (old === text) return false;
  if (process.env.DRY) { console.log(`--- would write ${path}\n${text.slice(0, 1500)}`); return true; }
  await writeFile(path, text);
  return true;
}

const today = chicagoToday();
const [ty, tm, td] = today.split("-").map(Number);
const months = [ymOf(ty, tm)];
if (td >= 25) months.push(tm === 12 ? ymOf(ty + 1, 1) : ymOf(ty, tm + 1)); // next month, for the manifest

await mkdir("calendars", { recursive: true });
let newest = null;
for (const ym of months) {
  const rows = await fetchMonth(ym);
  // Every DB day is published, even one without minyan times: the DB is the
  // schedule, so an empty day must not fall back to the app's built-in one.
  const days = rows.map(toDay);
  const withTimes = days.filter((d) => d.shacharis.length || d.mincha.length || d.maariv.length).length;
  console.log(`${ym}: ${rows.length} DB rows, ${withTimes} with minyan times`);
  if (!withTimes) continue; // month not in the DB yet: publish nothing
  const file = `calendars/month-data-${ym}.json`;
  const changed = await writeIfChanged(file, JSON.stringify(days, null, 2) + "\n");
  console.log(`  ${file} ${changed ? "updated" : "unchanged"}`);
  newest = { file, month: ym };
}

if (newest) {
  const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
  const cur = manifest.month_data;
  if (!cur || cur.file !== newest.file) {
    manifest.month_data = newest; // other keys kept as they are
    manifest.updated = new Date().toISOString();
    await writeIfChanged("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
    console.log(`manifest.month_data → ${newest.file}`);
  }
}
