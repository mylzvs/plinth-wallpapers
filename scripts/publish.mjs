// node scripts/publish.mjs prepare|process|finalize  (see .github/workflows/publish.yml)
// Publishes two kinds of reviewed uploads to this repo (served by GitHub Pages):
//   community wallpapers (table "submissions") -> community/community.json
//   "Made with Plinth" desktop setups (table "setups") -> setups/setups.json
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const SUPA = process.env.SUPABASE_URL?.replace(/\/$/, "");
const KEY = process.env.SUPABASE_SECRET_KEY;
if (!SUPA || !KEY) throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY must be set");
const BASE = "https://mylzvs.github.io/plinth-wallpapers/";
const WORK = "/tmp/plinth-work.json";
const auth = { apikey: KEY, ...(KEY.startsWith("eyJ") ? { Authorization: `Bearer ${KEY}` } : {}) };
const today = () => new Date().toISOString().slice(0, 10);

const KINDS = {
  submissions: {
    bucket: "submissions", dir: "community", catalog: "community/community.json", prefix: "community",
    empty: () => ({ collections: [{ id: "community", title: "Community", about: "Wallpapers made by people who use Plinth.", added: today(), wallpapers: [] }] }),
    list: (cat) => cat.collections[0].wallpapers,
    check: (w, h) => w >= 1920 && h >= 1080 && h <= w,
    entry: (s) => ({ title: s.title.trim(), submission: s.id, ...(s.credit ? { credit: s.credit.trim() } : {}), ...(s.link ? { link: s.link } : {}) }),
  },
  setups: {
    bucket: "setups", dir: "setups", catalog: "setups/setups.json", prefix: "setup",
    empty: () => ({ setups: [] }),
    list: (cat) => cat.setups,
    check: (w, h) => w >= 800 && h >= 500,
    entry: (s) => ({
      title: s.title.trim(), submission: s.id, apps: s.apps || [],
      ...(s.caption ? { caption: s.caption.trim() } : {}), ...(s.credit ? { credit: s.credit.trim() } : {}), ...(s.link ? { link: s.link } : {}),
    }),
  },
};

async function api(path, init = {}) {
  const r = await fetch(SUPA + path, { ...init, headers: { ...auth, "Content-Type": "application/json", ...init.headers } });
  if (!r.ok) throw new Error(`${init.method || "GET"} ${path}: ${r.status} ${await r.text()}`);
  return r;
}
const rows = async (table, q) => (await api(`/rest/v1/${table}?${q}`)).json();
const patch = (table, id, body) => api(`/rest/v1/${table}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(body) });
let IM;
function im(args) {
  IM ??= (() => { try { execFileSync("magick", ["-version"]); return "magick"; } catch { return "convert"; } })();
  return execFileSync(IM, args, { encoding: "utf8" }).trim();
}
const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "untitled";
const output = (k, v) => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);

const mode = process.argv[2];
if (mode === "prepare") {
  const work = { done: [] };
  let total = 0;
  for (const table of Object.keys(KINDS)) {
    const approved = await rows(table, "status=eq.approved&select=*&order=reviewed_at.asc");
    const removed = await rows(table, "status=eq.removed&file_url=not.is.null&select=*");
    work[table] = { approved, removed };
    total += approved.length + removed.length;
    console.log(`${table}: ${approved.length} to publish, ${removed.length} to take down`);
  }
  fs.writeFileSync(WORK, JSON.stringify(work));
  output("work", total ? "yes" : "no");
} else if (mode === "process") {
  const work = JSON.parse(fs.readFileSync(WORK, "utf8"));
  for (const [table, k] of Object.entries(KINDS)) {
    const { approved, removed } = work[table];
    if (!approved.length && !removed.length) continue;
    const cat = fs.existsSync(k.catalog) ? JSON.parse(fs.readFileSync(k.catalog, "utf8")) : k.empty();
    const items = k.list(cat);
    fs.mkdirSync(`${k.dir}/thumbs`, { recursive: true });

    for (const s of removed) {
      const i = items.findIndex((w) => w.submission === s.id);
      if (i >= 0) for (const p of [items[i].file, items[i].thumb]) fs.rmSync(p.replace(BASE, ""), { force: true });
      if (i >= 0) items.splice(i, 1);
      work.done.push({ table, id: s.id, body: { file_url: null, thumb_url: null } });
      console.log(`Took down ${s.title}`);
    }

    for (const s of approved) {
      try {
        const r = await api(`/storage/v1/object/${k.bucket}/${s.path}`);
        const src = `/tmp/${s.id}`;
        fs.writeFileSync(src, Buffer.from(await r.arrayBuffer()));
        const id = `${k.prefix}-${slug(s.title)}-${s.id.slice(0, 6)}`;
        const file = `${k.dir}/${id}.jpg`, thumb = `${k.dir}/thumbs/${id}.jpg`;
        im([src, "-auto-orient", "-strip", "-colorspace", "sRGB", "-quality", "90", file]);
        im([file, "-resize", "1200x", "-quality", "82", thumb]);
        const [width, height] = im([file, "-format", "%w %h", "info:"]).split(" ").map(Number);
        if (!k.check(width, height)) throw new Error(`bad size ${width}x${height}`);
        const color = "#" + im([file, "-resize", "1x1!", "-format", "%[hex:p{0,0}]", "info:"]).slice(0, 6).toLowerCase();
        const entry = { id, ...k.entry(s), width, height, bytes: fs.statSync(file).size, color, file: BASE + file, thumb: BASE + thumb, added: today() };
        const old = items.findIndex((w) => w.submission === s.id);
        if (old >= 0) items.splice(old, 1);
        items.unshift(entry);
        work.done.push({ table, id: s.id, bucket: k.bucket, path: s.path, body: { status: "published", published_at: new Date().toISOString(), file_url: entry.file, thumb_url: entry.thumb } });
        console.log(`Published ${s.title} as ${id}`);
      } catch (e) {
        console.error(`Couldn't publish ${s.title}: ${e.message}`);
        work.done.push({ table, id: s.id, body: { status: "pending" } });
      }
    }
    fs.writeFileSync(k.catalog, JSON.stringify(cat, null, 2) + "\n");
  }
  fs.writeFileSync(WORK, JSON.stringify(work));
} else if (mode === "finalize") {
  const work = JSON.parse(fs.readFileSync(WORK, "utf8"));
  for (const d of work.done) {
    await patch(d.table, d.id, d.body);
    if (d.path && d.body.status === "published") {
      await api(`/storage/v1/object/${d.bucket}`, { method: "DELETE", body: JSON.stringify({ prefixes: [d.path] }) });
    }
  }
  console.log(`Updated ${work.done.length}`);
} else {
  throw new Error("usage: publish.mjs prepare|process|finalize");
}
