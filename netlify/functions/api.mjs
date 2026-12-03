import { getStore } from "@netlify/blobs";

// Nombre de participantes : 5 par défaut, modifiable avec la variable d'environnement PARTICIPANTS.
const TARGET = Math.max(2, parseInt(process.env.PARTICIPANTS || "5", 10) || 5);
const CODE_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const ALPH = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const store = () => getStore({ name: "secret-santa", consistency: "strong" });
const json = (o, status = 200) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function hash(code) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ss:" + code));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 40);
}
const words = (s) => s.trim().split(/\s+/).filter(Boolean).length;

async function loadAll(s) {
  const { blobs } = await s.list({ prefix: "p-" });
  const out = [];
  for (const b of blobs) {
    const d = await s.get(b.key, { type: "json" });
    if (d) out.push({ id: b.key.slice(2), ...d });
  }
  return out.sort((x, y) => (x.at || 0) - (y.at || 0));
}

const publicProfile = (p) => p && { prenom: p.prenom, a: p.a, n: p.n, h: p.h };

async function state(s, code) {
  const parts = await loadAll(s);
  const draw = await s.get("draw", { type: "json" });
  const myId = code && CODE_RE.test(code) ? await hash(code) : null;
  const mine = myId ? parts.find((p) => p.id === myId) || null : null;
  let recipient = null;
  if (draw && draw.pairs && mine) recipient = publicProfile(parts.find((p) => p.id === draw.pairs[myId]));
  return {
    target: TARGET,
    count: parts.length,
    names: parts.map((p) => p.prenom),
    drawn: !!(draw && draw.pairs),
    me: publicProfile(mine),
    recipient,
  };
}

function clean(body) {
  const prenom = String(body.prenom || "").trim().slice(0, 40);
  const a = Array.isArray(body.a) ? body.a.map((x) => parseInt(x, 10)) : [];
  const n = Array.isArray(body.n) ? body.n.map((x) => String(x || "").trim()) : [];
  const h = Array.isArray(body.h) ? body.h.map((x) => String(x || "").trim()) : [];
  if (!prenom) return { err: "Le prénom est obligatoire." };
  if (a.length !== 3 || a.some((x) => !(x >= 0 && x <= 3))) return { err: "Chaque question doit avoir une réponse." };
  if (n.length !== 3 || n.some((x) => words(x) > 20 || x.length > 250)) return { err: "Chaque précision est limitée à 20 mots." };
  if (h.length !== 2 || h.some((x) => !x || x.length > 300)) return { err: "Les deux indices sont obligatoires (300 caractères maximum)." };
  return { data: { prenom, a, n, h } };
}

function derangement(ids) {
  const a = ids.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const r = new Uint32Array(1);
    crypto.getRandomValues(r);
    const j = r[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  // Un seul grand cercle : personne ne se tire elle-même.
  const pairs = {};
  a.forEach((id, i) => (pairs[id] = a[(i + 1) % a.length]));
  return pairs;
}

export default async (req) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, "");
  const s = store();

  try {
    if (req.method === "GET" && route === "state") {
      return json(await state(s, (url.searchParams.get("code") || "").toUpperCase()));
    }

    if (req.method === "POST" && route === "register") {
      const body = await req.json().catch(() => ({}));
      const code = String(body.code || "").toUpperCase();
      if (!CODE_RE.test(code)) return json({ error: "Code personnel invalide." }, 400);
      const { err, data } = clean(body);
      if (err) return json({ error: err }, 400);

      const draw = await s.get("draw", { type: "json" });
      if (draw && draw.pairs) return json({ error: "Le tirage a déjà eu lieu : les réponses sont verrouillées." }, 409);

      const id = await hash(code);
      const parts = await loadAll(s);
      const existing = parts.find((p) => p.id === id);
      if (!existing && parts.length >= TARGET) return json({ error: "Les " + TARGET + " places sont déjà prises." }, 409);

      await s.setJSON("p-" + id, { ...data, at: existing ? existing.at : Date.now() });

      const after = await loadAll(s);
      if (after.length >= TARGET) {
        await s.setJSON("draw", { pairs: derangement(after.map((p) => p.id)), at: Date.now() }, { onlyIfNew: true });
      }
      return json(await state(s, code));
    }

    if (req.method === "POST" && route === "admin") {
      const body = await req.json().catch(() => ({}));
      const admin = process.env.ADMIN_CODE;
      if (!admin || String(body.key || "") !== admin) return json({ error: "Code organisatrice incorrect ou non configuré." }, 403);
      if (body.action === "new-code") {
        // Donne un nouveau code à une participante qui a perdu le sien (réponses et tirage conservés).
        const all = await loadAll(s);
        const name = String(body.name || "").trim().toLowerCase();
        const matches = all.filter((p) => p.prenom.trim().toLowerCase() === name);
        if (matches.length !== 1) return json({ error: matches.length ? "Plusieurs inscrites portent ce prénom." : "Prénom introuvable." }, 400);
        const old = matches[0];
        let code, newId;
        do {
          const r = new Uint32Array(8);
          crypto.getRandomValues(r);
          const c = [...r].map((x) => ALPH[x % ALPH.length]).join("");
          code = c.slice(0, 4) + "-" + c.slice(4);
          newId = await hash(code);
        } while (all.some((p) => p.id === newId));
        const { id: _drop, ...data } = old;
        await s.setJSON("p-" + newId, data);
        const draw = await s.get("draw", { type: "json" });
        if (draw && draw.pairs) {
          const pairs = {};
          for (const [g, r] of Object.entries(draw.pairs)) pairs[g === old.id ? newId : g] = r === old.id ? newId : r;
          await s.setJSON("draw", { ...draw, pairs });
        }
        await s.delete("p-" + old.id);
        return json({ code, prenom: old.prenom });
      }
      if (body.action === "reset-draw") await s.delete("draw");
      if (body.action === "reset-all") {
        await s.delete("draw");
        const { blobs } = await s.list({ prefix: "p-" });
        for (const b of blobs) await s.delete(b.key);
      }
      const parts = await loadAll(s);
      const draw = await s.get("draw", { type: "json" });
      return json({ target: TARGET, names: parts.map((p) => p.prenom), drawn: !!(draw && draw.pairs) });
    }

    return json({ error: "Introuvable." }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: "Erreur du serveur, réessaie dans un instant." }, 500);
  }
};

export const config = { path: "/api/*" };
