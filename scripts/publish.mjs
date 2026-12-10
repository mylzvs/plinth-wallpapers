// node scripts/publish.mjs prepare|process|finalize  (see .github/workflows/publish.yml)
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const SUPA = process.env.SUPABASE_URL?.replace(/\/$/, "");
const KEY = process.env.SUPABASE_SECRET_KEY;
if (!SUPA || !KEY) throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY must be set");
const BASE = "https://mylzvs.github.io/plinth-wallpapers/";
const DIR = "community";
const CATALOG = `${DIR}/community.json`;
const WORK = "/tmp/plinth-work.json";
const auth = { apikey: KEY, ...(KEY.startsWith("eyJ") ? { Authorization: `Bearer ${KEY}` } : {}) };

async function api(path, init = {}) {
  const r = await fetch(SUPA + path, { ...init, headers: { ...auth, "Content-Type": "application/json", ...init.headers } });
  if (!r.ok) throw new Error(`${init.method || "GET"} ${path}: ${r.status} ${await r.text()}`);
  return r;
}
const rows = async (q) => (await api(`/rest/v1/submissions?${q}`)).json();
const patch = (id, body) => api(`/rest/v1/submissions?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(body) });
let IM;
function im(args) {
  IM ??= (() => { try { execFileSync("magick", ["-version"]); return "magick"; } catch { return "convert"; } })();
  return execFileSync(IM, args, { encoding: "utf8" }).trim();
}
const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "wallpaper";
const output = (k, v) => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);

function loadCatalog() {
  if (fs.existsSync(CATALOG)) return JSON.parse(fs.readFileSync(CATALOG, "utf8"));
  return { collections: [{ id: "community", title: "Community", about: "Wallpapers made by people who use Plinth.", added: new Date().toISOString().slice(0, 10), wallpapers: [] }] };
}

const mode = process.argv[2];
if (mode === "prepare") {
  const approved = await rows("status=eq.approved&select=*&order=reviewed_at.asc");
  const removed = await rows("status=eq.removed&file_url=not.is.null&select=*");
  fs.writeFileSync(WORK, JSON.stringify({ approved, removed, done: [] }));
  console.log(`${approved.length} to publish, ${removed.length} to take down`);
  output("work", approved.length || removed.length ? "yes" : "no");
} else if (mode === "process") {
  const work = JSON.parse(fs.readFileSync(WORK, "utf8"));
  const cat = loadCatalog();
  const walls = cat.collections[0].wallpapers;
  fs.mkdirSync(`${DIR}/thumbs`, { recursive: true });

  for (const s of work.removed) {
    const i = walls.findIndex((w) => w.submission === s.id);
    if (i >= 0) {
      const w = walls.splice(i, 1)[0];
      for (const p of [w.file, w.thumb]) fs.rmSync(p.replace(BASE, ""), { force: true });
    }
    work.done.push({ id: s.id, body: { file_url: null, thumb_url: null } });
    console.log(`Took down ${s.title}`);
  }

  for (const s of work.approved) {
    try {
      const r = await api(`/storage/v1/object/submissions/${s.path}`);
      const src = `/tmp/${s.id}`;
      fs.writeFileSync(src, Buffer.from(await r.arrayBuffer()));
      const id = `community-${slug(s.title)}-${s.id.slice(0, 6)}`;
      const file = `${DIR}/${id}.jpg`, thumb = `${DIR}/thumbs/${id}.jpg`;
      im([src, "-auto-orient", "-strip", "-colorspace", "sRGB", "-quality", "90", file]);
      im([file, "-resize", "1200x", "-quality", "82", thumb]);
      const [width, height] = im([file, "-format", "%w %h", "info:"]).split(" ").map(Number);
      if (width < 1920 || height < 1080 || height > width) throw new Error(`bad size ${width}x${height}`);
      const color = "#" + im([file, "-resize", "1x1!", "-format", "%[hex:p{0,0}]", "info:"]).slice(0, 6).toLowerCase();
      const entry = {
        id, title: s.title.trim(), width, height, bytes: fs.statSync(file).size, color,
        file: BASE + file, thumb: BASE + thumb, submission: s.id,
        ...(s.credit ? { credit: s.credit.trim() } : {}), ...(s.link ? { link: s.link } : {}),
        added: new Date().toISOString().slice(0, 10),
      };
      const old = walls.findIndex((w) => w.submission === s.id);
      if (old >= 0) walls.splice(old, 1);
      walls.unshift(entry);
      work.done.push({ id: s.id, path: s.path, body: { status: "published", published_at: new Date().toISOString(), file_url: entry.file, thumb_url: entry.thumb } });
      console.log(`Published ${s.title} as ${id}`);
    } catch (e) {
      console.error(`Couldn't publish ${s.title}: ${e.message}`);
      work.done.push({ id: s.id, body: { status: "pending", reject_reason: null } });
    }
  }
  fs.writeFileSync(CATALOG, JSON.stringify(cat, null, 2) + "\n");
  fs.writeFileSync(WORK, JSON.stringify(work));
} else if (mode === "finalize") {
  const work = JSON.parse(fs.readFileSync(WORK, "utf8"));
  for (const d of work.done) {
    await patch(d.id, d.body);
    if (d.path && d.body.status === "published") {
      await api(`/storage/v1/object/submissions`, { method: "DELETE", body: JSON.stringify({ prefixes: [d.path] }) });
    }
  }
  console.log(`Updated ${work.done.length}`);
} else {
  throw new Error("usage: publish.mjs prepare|process|finalize");
}
