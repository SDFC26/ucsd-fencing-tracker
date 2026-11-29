// UCSD Fencing Meet Tracker — Cloudflare Worker + Durable Object.
//
// The Worker serves the static app from ./public (Workers Static Assets) and
// forwards every /api/* request to a single Durable Object ("MeetHub"). The
// Durable Object stores all meets and matches and pushes every change to the
// open phones over WebSockets, so scores update live without polling.
//
// Reading is public. Changing anything requires the scorekeeper passcode,
// stored as the Worker secret SCOREKEEPER_PIN (never in the code).

import { DurableObject } from "cloudflare:workers";
// Meets entered in the first (Claude-hosted) version, loaded once on first start.
import seed from "./seed.json";

const WEAPONS = ["sabre", "foil", "epee"];
const GENDERS = ["men", "women"];
const BOUTS_PER_WEAPON = 9;
const MAX_FAILED_LOGINS = 10;          // per IP, per window
const FAILED_LOGIN_WINDOW_MS = 10 * 60 * 1000;

// The address everyone should end up on, and look-alike addresses that send people there.
const MAIN_HOST = "tritonfencing.live";
const REDIRECT_HOSTS = new Set(["www.tritonfencing.live", "tritonsfencing.live", "www.tritonsfencing.live"]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (REDIRECT_HOSTS.has(url.hostname)) {
      return Response.redirect("https://" + MAIN_HOST + url.pathname + url.search, 301);
    }
    if (url.pathname.startsWith("/api/")) {
      const hub = env.MEET_HUB.get(env.MEET_HUB.idFromName("season"));
      return hub.fetch(request);
    }
    // Anything that isn't a static file or the API.
    return env.ASSETS.fetch(request);
  },
};

// ---------- helpers ----------
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const fail = (status, message) => json({ error: message }, status);

function newId() {
  const b = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(b, (x) => x.toString(36).padStart(2, "0")).join("").slice(0, 16);
}
function cleanText(v, max) {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}
function cleanDate(v) {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}
function cleanLogo(v) {
  return typeof v === "string" && /^[a-z0-9-]{1,80}$/.test(v) ? v : null;
}
function cleanCount(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= BOUTS_PER_WEAPON ? n : null;
}
// Constant-time string comparison so the passcode can't be guessed by timing.
function sameSecret(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

export class MeetHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.failed = new Map(); // ip -> {count, since}
    // Answer keep-alive pings without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    // First start only: load the earlier results if the database is empty.
    ctx.blockConcurrencyWhile(async () => {
      if (await ctx.storage.get("meta:seeded")) return;
      const existing = await ctx.storage.list({ prefix: "event:", limit: 1 });
      if (existing.size === 0 && seed && Array.isArray(seed.events)) {
        const entries = {};
        seed.events.forEach((e) => (entries["event:" + e.id] = e));
        (seed.matches || []).forEach((m) => (entries["match:" + m.id] = m));
        await ctx.storage.put(entries);
      }
      await ctx.storage.put("meta:seeded", true);
    });
  }

  // ----- storage -----
  async all(prefix) {
    const m = await this.ctx.storage.list({ prefix });
    return Array.from(m.values());
  }
  async snapshot() {
    const [events, matches] = await Promise.all([this.all("event:"), this.all("match:")]);
    events.sort((a, b) => (b.date || "").localeCompare(a.date || "") || b.createdAt - a.createdAt);
    matches.sort((a, b) => a.createdAt - b.createdAt);
    return { events, matches };
  }
  broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(text); } catch (e) { /* closed socket; runtime cleans it up */ }
    }
  }

  // ----- auth -----
  checkPin(request) {
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const now = Date.now();
    const rec = this.failed.get(ip);
    if (rec && now - rec.since > FAILED_LOGIN_WINDOW_MS) this.failed.delete(ip);
    const cur = this.failed.get(ip);
    if (cur && cur.count >= MAX_FAILED_LOGINS) return { ok: false, status: 429, message: "Too many wrong passcodes. Wait 10 minutes and try again." };
    // Ignore stray spaces or line breaks around the passcode (easy to paste by accident).
    const pin = String(this.env.SCOREKEEPER_PIN || "").trim();
    if (!pin) return { ok: false, status: 503, message: "No scorekeeper passcode is set up yet. Add the SCOREKEEPER_PIN secret in Cloudflare." };
    const given = (request.headers.get("x-scorekeeper-pin") || "").trim();
    if (given && sameSecret(given, pin)) return { ok: true };
    const next = cur || { count: 0, since: now };
    next.count++;
    this.failed.set(ip, next);
    return { ok: false, status: 401, message: "That passcode isn't right." };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");
    const method = request.method;

    // Live updates
    if (path === "/api/live") {
      if (request.headers.get("upgrade") !== "websocket") return fail(426, "Expected a WebSocket.");
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].send(JSON.stringify({ type: "snapshot", ...(await this.snapshot()) }));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (path === "/api/state" && method === "GET") return json(await this.snapshot());

    // Everything below changes data and needs the passcode.
    if (method === "GET") return fail(404, "Not found.");
    const auth = this.checkPin(request);
    if (!auth.ok) return fail(auth.status, auth.message);
    if (path === "/api/login" && method === "POST") return json({ ok: true });

    let body = {};
    if (method === "POST" || method === "PATCH") {
      try { body = await request.json(); } catch (e) { return fail(400, "The request body isn't valid JSON."); }
      if (!body || typeof body !== "object") return fail(400, "The request body must be an object.");
    }

    // ---- meets ----
    if (path === "/api/events" && method === "POST") {
      const name = cleanText(body.name, 60), date = cleanDate(body.date);
      if (!name || !date) return fail(400, "A meet needs a name and a date.");
      const now = Date.now();
      const ev = { id: newId(), name, date, createdAt: now, updatedAt: now };
      await this.ctx.storage.put("event:" + ev.id, ev);
      this.broadcast({ type: "upsert", kind: "event", doc: ev });
      return json(ev, 201);
    }
    let m = path.match(/^\/api\/events\/([a-z0-9]{1,40})$/);
    if (m) {
      const key = "event:" + m[1];
      const ev = await this.ctx.storage.get(key);
      if (!ev) return fail(404, "That meet doesn't exist.");
      if (method === "PATCH") {
        if ("name" in body) { const n = cleanText(body.name, 60); if (!n) return fail(400, "The meet name can't be empty."); ev.name = n; }
        if ("date" in body) { const d = cleanDate(body.date); if (!d) return fail(400, "That date isn't valid."); ev.date = d; }
        ev.updatedAt = Date.now();
        await this.ctx.storage.put(key, ev);
        this.broadcast({ type: "upsert", kind: "event", doc: ev });
        return json(ev);
      }
      if (method === "DELETE") {
        const gone = (await this.all("match:")).filter((x) => x.eventId === ev.id);
        await this.ctx.storage.delete(gone.map((x) => "match:" + x.id).concat(key));
        gone.forEach((x) => this.broadcast({ type: "delete", kind: "match", id: x.id }));
        this.broadcast({ type: "delete", kind: "event", id: ev.id });
        return json({ ok: true });
      }
    }

    // ---- matches ----
    if (path === "/api/matches" && method === "POST") {
      const eventId = cleanText(body.eventId, 40);
      if (!(await this.ctx.storage.get("event:" + eventId))) return fail(400, "Pick a meet for this match.");
      if (!GENDERS.includes(body.gender)) return fail(400, "A match is either men or women.");
      const opponent = cleanText(body.opponent, 40);
      if (!opponent) return fail(400, "A match needs an opponent.");
      const now = Date.now();
      const match = {
        id: newId(), eventId, gender: body.gender, opponent,
        short: cleanText(body.short, 12) || opponent.slice(0, 12),
        logo: cleanLogo(body.logo), createdAt: now, updatedAt: now,
      };
      WEAPONS.forEach((w) => (match[w] = { u: 0, o: 0 }));
      await this.ctx.storage.put("match:" + match.id, match);
      this.broadcast({ type: "upsert", kind: "match", doc: match });
      return json(match, 201);
    }
    m = path.match(/^\/api\/matches\/([a-z0-9]{1,40})$/);
    if (m) {
      const key = "match:" + m[1];
      const match = await this.ctx.storage.get(key);
      if (!match) return fail(404, "That match doesn't exist.");
      if (method === "PATCH") {
        // Body: { weapon: "sabre", side: "u" | "o", value: 0..9 }
        if (!WEAPONS.includes(body.weapon) || !["u", "o"].includes(body.side)) return fail(400, "Unknown weapon or side.");
        const value = cleanCount(body.value);
        if (value === null) return fail(400, "A weapon score is a whole number from 0 to 9.");
        const cell = { ...match[body.weapon], [body.side]: value };
        if (cell.u + cell.o > BOUTS_PER_WEAPON) return fail(409, "Each weapon has only 9 bouts.");
        match[body.weapon] = cell;
        match.updatedAt = Date.now();
        await this.ctx.storage.put(key, match);
        this.broadcast({ type: "upsert", kind: "match", doc: match });
        return json(match);
      }
      if (method === "DELETE") {
        await this.ctx.storage.delete(key);
        this.broadcast({ type: "delete", kind: "match", id: match.id });
        return json({ ok: true });
      }
    }
    return fail(404, "Not found.");
  }

  // Hibernation API: nothing to do on messages (pings are auto-answered).
  async webSocketMessage(ws, message) {}
  async webSocketClose(ws, code) { try { ws.close(code, "bye"); } catch (e) {} }
}
