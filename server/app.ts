import express, { type Request, type Response, type NextFunction } from "express";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.ts";
import { randomBytes } from "node:crypto";
import {
  SESSION_COOKIE,
  SESSION_DAYS,
  createRateLimit,
  createSession,
  hashPassword,
  hostForSession,
  newToken,
  readCookie,
  safeEqual,
  sha256,
  verifyPassword,
} from "./auth.ts";
import type { CalendarBusy, CalendarProvider, ProviderAuth, Providers } from "./calendar.ts";
import { addStarterSetup, type Answer, type AvailabilityRule, type Booking, type CalendarProviderId, type EventType, type Host, type Question } from "./db.ts";
import { buildEmails, parseAnswers, type Change, type SendEmail } from "./notify.ts";
import { availableSlots, isSlotAvailable } from "./slots.ts";

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Integrations = { config: Config; providers: Providers; smtp: SendEmail | null };

const PROVIDER_IDS: CalendarProviderId[] = ["google", "microsoft"];

export function createApi(db: DatabaseSync, { config, providers, smtp }: Integrations) {
  const api = express.Router();
  api.use(express.json());

  api.get("/health", (_req, res) => {
    db.prepare("SELECT 1").get();
    res.json({ ok: true });
  });

  const getHost = (id: number) => db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as Host;
  /** The signed-in host; every dashboard route starts here. */
  const me = (req: Request) => {
    const host = hostForSession(db, readCookie(req.headers.cookie, SESSION_COOKIE));
    if (!host) throw new HttpError(401, "Please log in.");
    return host;
  };
  const hostBySlug = (slug: string) => {
    const host = db.prepare("SELECT * FROM hosts WHERE slug = ?").get(slug) as Host | undefined;
    if (!host) throw new HttpError(404, "This scheduling page does not exist.");
    return host;
  };
  const eventBySlug = (host: Host, slug: string) => {
    const et = db.prepare("SELECT * FROM event_types WHERE host_id = ? AND slug = ? AND active = 1").get(host.id, slug);
    if (!et) throw new HttpError(404, "This event type is not available.");
    return toEventType(et);
  };
  const rulesFor = (hostId: number) =>
    db.prepare("SELECT * FROM availability_rules WHERE host_id = ? ORDER BY weekday, start_minute").all(hostId) as AvailabilityRule[];
  const busyFor = (hostId: number, excludeBookingId = 0) =>
    db
      .prepare(
        `SELECT b.start_utc, b.end_utc FROM bookings b JOIN event_types e ON e.id = b.event_type_id
         WHERE e.host_id = ? AND b.status = 'active' AND b.end_utc > ? AND b.id != ?`,
      )
      .all(hostId, new Date().toISOString(), excludeBookingId) as { start_utc: string; end_utc: string }[];
  const bookingByToken = (token: string) => {
    const booking = db.prepare("SELECT * FROM bookings WHERE token = ?").get(token) as Booking | undefined;
    if (!booking) throw new HttpError(404, "Booking not found.");
    return booking;
  };
  const bookingContext = (b: Booking) => {
    const eventType = toEventType(db.prepare("SELECT * FROM event_types WHERE id = ?").get(b.event_type_id));
    const host = db.prepare("SELECT * FROM hosts WHERE id = ?").get(eventType.host_id) as Host;
    return { booking: b, eventType, host };
  };
  const bookingView = (b: Booking) => {
    const { eventType, host } = bookingContext(b);
    const { calendar_event_id: _, ...booking } = b;
    return { booking, eventType, host: publicHost(host), emailed: emailSender(host) !== null };
  };
  const ownerView = (id: number) => {
    const { calendar_refresh_token, password_hash: _p, reset_hash: _r, reset_expires: _e, ...host } = getHost(id);
    return {
      ...host,
      calendar_provider: calendar_refresh_token ? host.calendar_provider : "",
      providers_configured: { google: providers.google.configured(), microsoft: providers.microsoft.configured() },
      smtp_configured: smtp !== null,
      email_enabled: emailSender(getHost(id)) !== null,
    };
  };

  // ---------- Calendar and email plumbing ----------

  /** The host's connected calendar, if any. */
  const connected = (host: Host): CalendarProvider | null =>
    host.calendar_provider && host.calendar_refresh_token && providers[host.calendar_provider].configured()
      ? providers[host.calendar_provider]
      : null;
  const authFor = (host: Host): ProviderAuth => ({
    refreshToken: host.calendar_refresh_token,
    onRefreshToken: (token) => db.prepare("UPDATE hosts SET calendar_refresh_token = ? WHERE id = ?").run(token, host.id),
  });
  const meetingLabel = (host: Host) => connected(host)?.meetingLabel ?? "";

  /** Microsoft 365 mailbox when chosen and connected, otherwise SMTP; null means email is off. */
  function emailSender(host: Host): SendEmail | null {
    const provider = connected(host);
    if (host.email_via === "microsoft" && provider?.sendMail) return (e) => provider.sendMail!(authFor(host), e);
    return smtp;
  }

  /** Emails go out in the background; a mail server hiccup must never fail a booking. */
  function notify(change: Change, token: string) {
    const ctx = bookingContext(bookingByToken(token));
    const send = emailSender(ctx.host);
    const emails = buildEmails(change, { ...ctx, publicUrl: config.publicUrl, meetingLabel: meetingLabel(ctx.host) });
    if (!send) {
      for (const e of emails) console.log(`[email not sent: no email delivery configured] to=${e.to} subject="${e.subject}"`);
      return;
    }
    void (async () => {
      for (const e of emails) {
        if (!e.to) continue;
        try {
          await send(e);
        } catch (err) {
          console.error(`Failed to send email to ${e.to}:`, err);
        }
      }
    })();
  }

  /**
   * Sends a new booking to the host's webhook in the background, in the format the MGX control panel
   * expects at POST /api/bokningar. The booking token is the id, so a retry never creates a duplicate.
   * A webhook failure is logged and retried a few times, but never fails the booking.
   */
  function postWebhook(token: string) {
    const { booking: b, eventType, host } = bookingContext(bookingByToken(token));
    if (!host.webhook_url) return;
    const hook = { url: host.webhook_url, secret: host.webhook_secret };
    const payload = {
      namn: b.invitee_name,
      foretag: b.company || b.invitee_name,
      epost: b.invitee_email,
      typ: "demo",
      tid: b.start_utc,
      minuter: Math.min(480, Math.max(15, eventType.duration)),
      meddelande: [eventType.title, answerLines(b), b.notes].filter(Boolean).join("\n\n").slice(0, 5000),
      kalla: new URL(config.publicUrl).host,
      id: b.token,
    };
    void (async () => {
      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          const res = await fetch(hook.url, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(hook.secret ? { Authorization: `Bearer ${hook.secret}` } : {}) },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(20_000),
          });
          if (res.ok) return void console.log(`Booking ${b.id} sent to webhook (${res.status})`);
          const detail = (await res.text()).slice(0, 300);
          console.error(`Webhook answered ${res.status} for booking ${b.id}: ${detail}`);
          if (res.status >= 400 && res.status < 500 && res.status !== 429) return; // won't get better by retrying
        } catch (err) {
          console.error(`Webhook failed for booking ${b.id} (attempt ${attempt}):`, (err as Error).message);
        }
        await new Promise((r) => setTimeout(r, attempt * 15_000));
      }
    })();
  }

  const busyCache = new Map<string, { at: number; busy: CalendarBusy[] }>();
  /**
   * Busy times from the host's connected calendar, cached for a minute so browsing months stays fast.
   * If the calendar can't be read, booking still works on Cadence's own bookings alone.
   */
  async function calendarBusy(host: Host, from: Temporal.Instant, to: Temporal.Instant, fresh = false) {
    const provider = connected(host);
    if (!provider) return [];
    const key = `${host.id}|${host.calendar_provider}|${from}|${to}`;
    const hit = busyCache.get(key);
    if (!fresh && hit && hit.at > Date.now() - 60_000) return hit.busy;
    try {
      const busy = await provider.busy(authFor(host), from.toString(), to.toString(), host.timezone);
      if (busyCache.size > 1000) busyCache.clear();
      busyCache.set(key, { at: Date.now(), busy });
      return busy;
    } catch (err) {
      console.error(`Could not read busy times from ${provider.id}:`, (err as Error).message);
      return [];
    }
  }

  /** Reminders a booking at this start time still needs: none inside 25 hours / 2 hours of booking. */
  const reminderFlags = (start: Temporal.Instant) => {
    const hoursAway = start.since(Temporal.Now.instant()).total("hours");
    return { reminded_24h: hoursAway < 25 ? 1 : 0, reminded_1h: hoursAway < 2 ? 1 : 0 };
  };

  /** Emails invitees 24 hours and 1 hour before their meeting. Run every minute. */
  function sendDueReminders(now = Temporal.Now.instant()) {
    const at = (hours: number) => now.add({ hours }).toString();
    const soon = db
      .prepare("SELECT token FROM bookings WHERE status = 'active' AND reminded_1h = 0 AND start_utc > ? AND start_utc <= ?")
      .all(now.toString(), at(1)) as { token: string }[];
    for (const { token } of soon) {
      db.prepare("UPDATE bookings SET reminded_1h = 1, reminded_24h = 1 WHERE token = ?").run(token);
      notify({ kind: "reminder" }, token);
    }
    const tomorrow = db
      .prepare("SELECT token FROM bookings WHERE status = 'active' AND reminded_24h = 0 AND start_utc > ? AND start_utc <= ?")
      .all(at(2), at(24)) as { token: string }[];
    for (const { token } of tomorrow) {
      db.prepare("UPDATE bookings SET reminded_24h = 1 WHERE token = ?").run(token);
      notify({ kind: "reminder" }, token);
    }
  }

  async function createCalendarEvent(b: Booking) {
    const { eventType, host } = bookingContext(b);
    const provider = connected(host);
    if (eventType.location_kind !== "online_meeting" || !provider) return;
    try {
      const { eventId, meetingUrl } = await provider.createEvent(authFor(host), {
        requestId: b.token,
        summary: `${eventType.title}: ${b.invitee_name}`,
        description: [b.notes, answerLines(b), `${b.invitee_name} <${b.invitee_email}>`].filter(Boolean).join("\n\n"),
        start: b.start_utc,
        end: b.end_utc,
      });
      db.prepare("UPDATE bookings SET calendar_provider = ?, calendar_event_id = ?, meeting_url = ? WHERE id = ?").run(
        provider.id,
        eventId,
        meetingUrl,
        b.id,
      );
    } catch (err) {
      console.error(`Could not create ${provider.id} calendar event:`, err);
    }
  }

  async function updateCalendarEvent(b: Booking, action: "move" | "delete") {
    const { host } = bookingContext(b);
    const provider = connected(host);
    // Only the account that created the event can change it.
    if (!b.calendar_event_id || !provider || provider.id !== b.calendar_provider) return;
    try {
      if (action === "move") await provider.moveEvent(authFor(host), b.calendar_event_id, b.start_utc, b.end_utc);
      else await provider.deleteEvent(authFor(host), b.calendar_event_id);
    } catch (err) {
      console.error(`Could not ${action} ${provider.id} calendar event:`, err);
    }
  }

  // Signed out, the landing page follows the first host (its "try booking" link and language).
  api.get("/locale", (req, res) => {
    const host = hostForSession(db, readCookie(req.headers.cookie, SESSION_COOKIE)) ?? getHost(1);
    res.json({ language: host?.language ?? "en", hostSlug: host?.slug ?? "" });
  });

  // ---------- Accounts ----------

  const loginLimit = createRateLimit(10, 15 * 60_000);
  const secureCookie = config.publicUrl.startsWith("https://");
  const startSession = (res: Response, hostId: number) => {
    res.cookie(SESSION_COOKIE, createSession(db, hostId), {
      httpOnly: true,
      sameSite: "lax",
      secure: secureCookie,
      path: "/",
      maxAge: SESSION_DAYS * 86_400_000,
    });
  };
  const hostByEmail = (email: string) =>
    db.prepare("SELECT * FROM hosts WHERE lower(email) = lower(?)").get(email.trim()) as Host | undefined;
  const requirePassword = (value: unknown) => {
    const s = String(value ?? "");
    if (s.length < 8) throw new HttpError(400, "Password must be at least 8 characters.");
    if (s.length > 200) throw new HttpError(400, "Password is too long.");
    return s;
  };

  api.get("/auth/config", (_req, res) => {
    res.json({ signupOpen: config.signupCode !== "", resetByEmail: smtp !== null });
  });

  api.post("/auth/signup", (req, res) => {
    const body = req.body ?? {};
    if (!config.signupCode) throw new HttpError(403, "Registration is closed.");
    if (!safeEqual(String(body.code ?? "").trim(), config.signupCode)) throw new HttpError(403, "Wrong invite code.");
    const name = requireText(body.name, "Name");
    const email = requireEmail(body.email);
    const slug = requireSlug(body.slug);
    const password = requirePassword(body.password);
    const language = body.language === "sv" ? "sv" : "en";
    let timezone = "Europe/Stockholm";
    try {
      timezone = parseTimezone(body.timezone);
    } catch {}
    if (hostByEmail(email)) throw new HttpError(409, "An account with that email already exists.");
    if (db.prepare("SELECT id FROM hosts WHERE slug = ?").get(slug)) throw new HttpError(409, "That URL is taken.");
    db.exec("BEGIN");
    try {
      const { lastInsertRowid } = db
        .prepare("INSERT INTO hosts (name, slug, email, timezone, language, password_hash) VALUES (?, ?, ?, ?, ?, ?)")
        .run(name, slug, email, timezone, language, hashPassword(password));
      addStarterSetup(db, Number(lastInsertRowid), language);
      db.exec("COMMIT");
      startSession(res, Number(lastInsertRowid));
      res.status(201).json(ownerView(Number(lastInsertRowid)));
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });

  api.post("/auth/login", (req, res) => {
    const email = String(req.body?.email ?? "");
    // Limited per IP and per account: behind a proxy the IP alone can be forged via X-Forwarded-For.
    const keys = [req.ip ?? "", `account:${email.trim().toLowerCase()}`];
    if (keys.some(loginLimit.blocked)) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
    const host = hostByEmail(email) ?? (db.prepare("SELECT * FROM hosts WHERE slug = lower(?)").get(email.trim()) as Host | undefined);
    if (!host?.password_hash || !verifyPassword(String(req.body?.password ?? ""), host.password_hash)) {
      keys.forEach(loginLimit.fail);
      throw new HttpError(401, "Wrong email or password.");
    }
    startSession(res, host.id);
    res.json(ownerView(host.id));
  });

  api.post("/auth/logout", (req, res) => {
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.status(204).end();
  });

  // Always answers the same, so it can't be used to find out which emails have accounts.
  api.post("/auth/forgot", async (req, res) => {
    const email = String(req.body?.email ?? "");
    const keys = [req.ip ?? "", `account:${email.trim().toLowerCase()}`];
    if (keys.some(loginLimit.blocked)) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
    keys.forEach(loginLimit.fail);
    const host = hostByEmail(email);
    if (host) {
      const token = newToken();
      const expires = new Date(Date.now() + 60 * 60_000).toISOString();
      db.prepare("UPDATE hosts SET reset_hash = ?, reset_expires = ? WHERE id = ?").run(sha256(token), expires, host.id);
      const url = `${config.publicUrl}/reset/${token}`;
      const sv = host.language === "sv";
      const text = sv
        ? `Hej ${host.name},\n\nKlicka på länken för att välja ett nytt lösenord. Den gäller i en timme.\n\n${url}\n\nBad du inte om det här kan du strunta i mejlet.`
        : `Hi ${host.name},\n\nFollow this link to choose a new password. It works for one hour.\n\n${url}\n\nIf you didn't ask for this, you can ignore this email.`;
      if (!smtp) console.log(`[password reset not emailed: SMTP is not configured] ${host.email}: ${url}`);
      else {
        try {
          await smtp({ to: host.email, subject: sv ? "Nytt lösenord" : "Reset your password", text, html: "" });
        } catch (err) {
          console.error("Could not send password reset email:", err);
        }
      }
    }
    res.json({ ok: true });
  });

  api.post("/auth/reset", (req, res) => {
    const token = String(req.body?.token ?? "");
    const password = requirePassword(req.body?.password);
    const host = db
      .prepare("SELECT * FROM hosts WHERE reset_hash = ? AND reset_hash != '' AND reset_expires > ?")
      .get(sha256(token), new Date().toISOString()) as Host | undefined;
    if (!host) throw new HttpError(400, "This reset link has expired. Ask for a new one.");
    db.prepare("UPDATE hosts SET password_hash = ?, reset_hash = '', reset_expires = '' WHERE id = ?").run(hashPassword(password), host.id);
    db.prepare("DELETE FROM sessions WHERE host_id = ?").run(host.id);
    startSession(res, host.id);
    res.json(ownerView(host.id));
  });

  api.post("/auth/password", (req, res) => {
    const host = me(req);
    if (!verifyPassword(String(req.body?.current ?? ""), host.password_hash)) throw new HttpError(400, "Your current password is wrong.");
    db.prepare("UPDATE hosts SET password_hash = ? WHERE id = ?").run(hashPassword(requirePassword(req.body?.password)), host.id);
    db.prepare("DELETE FROM sessions WHERE host_id = ?").run(host.id);
    startSession(res, host.id);
    res.json({ ok: true });
  });

  // ---------- Public booking pages ----------

  api.get("/public/:host", (req, res) => {
    const host = hostBySlug(req.params.host);
    const eventTypes = db.prepare("SELECT * FROM event_types WHERE host_id = ? AND active = 1 ORDER BY duration").all(host.id).map(toEventType);
    res.json({ host: publicHost(host), eventTypes });
  });

  api.get("/public/:host/:event", (req, res) => {
    const host = hostBySlug(req.params.host);
    res.json({ host: publicHost(host), eventType: eventBySlug(host, req.params.event) });
  });

  api.get("/public/:host/:event/slots", async (req, res) => {
    const host = hostBySlug(req.params.host);
    const eventType = eventBySlug(host, req.params.event);
    const timezone = parseTimezone(req.query.tz);
    const month = parseMonth(req.query.month);
    // Two days of margin each side covers every time zone and buffer.
    const external = await calendarBusy(
      host,
      month.toPlainDate({ day: 1 }).subtract({ days: 2 }).toZonedDateTime("UTC").toInstant(),
      month.toPlainDate({ day: month.daysInMonth }).add({ days: 2 }).toZonedDateTime("UTC").toInstant(),
    );
    const days = availableSlots({
      eventType,
      hostTimezone: host.timezone,
      rules: rulesFor(host.id),
      busy: [...busyFor(host.id), ...external],
      from: month.toPlainDate({ day: 1 }),
      to: month.toPlainDate({ day: month.daysInMonth }),
      inviteeTimezone: timezone,
    });
    res.json({ timezone, days });
  });

  api.post("/public/:host/:event/book", async (req, res) => {
    const host = hostBySlug(req.params.host);
    const eventType = eventBySlug(host, req.params.event);
    const body = req.body ?? {};
    const name = requireText(body.name, "Name");
    const email = requireEmail(body.email);
    const timezone = parseTimezone(body.timezone);
    const start = parseInstant(body.start);
    const answers: Answer[] = eventType.questions.map((q) => {
      const answer = String(body.answers?.[q.id] ?? "").trim().slice(0, 1000);
      if (q.required && !answer) throw new HttpError(400, `Please answer: ${q.label}`);
      return { label: q.label, answer };
    });
    const external = await calendarBusy(host, start.subtract({ hours: 24 }), start.add({ hours: 24 }), true);
    const flags = reminderFlags(start);

    // Check-then-insert inside one write transaction so two invitees can't take the same slot.
    const token = randomUUID();
    db.exec("BEGIN IMMEDIATE");
    try {
      const ok = isSlotAvailable(
        { eventType, hostTimezone: host.timezone, rules: rulesFor(host.id), busy: [...busyFor(host.id), ...external], inviteeTimezone: timezone },
        start.toString(),
      );
      if (!ok) throw new HttpError(409, "That time is no longer available. Please pick another.");
      db.prepare(
        `INSERT INTO bookings (token, event_type_id, start_utc, end_utc, invitee_name, invitee_email, invitee_timezone, company, notes, created_at,
           answers, reminded_24h, reminded_1h)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        token,
        eventType.id,
        start.toString(),
        start.add({ minutes: eventType.duration }).toString(),
        name,
        email,
        timezone,
        String(body.company ?? "").trim().slice(0, 200),
        String(body.notes ?? "").slice(0, 2000),
        new Date().toISOString(),
        JSON.stringify(answers),
        flags.reminded_24h,
        flags.reminded_1h,
      );
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    await createCalendarEvent(bookingByToken(token));
    notify({ kind: "booked" }, token);
    postWebhook(token);
    res.status(201).json(bookingView(bookingByToken(token)));
  });

  // ---------- Invitee self-service (by secret token) ----------

  api.get("/bookings/:token", (req, res) => {
    res.json(bookingView(bookingByToken(req.params.token)));
  });

  api.post("/bookings/:token/cancel", async (req, res) => {
    const b = bookingByToken(req.params.token);
    await cancelBooking(b, String(req.body?.reason ?? ""), "invitee");
    res.json(bookingView(bookingByToken(b.token)));
  });

  api.post("/bookings/:token/reschedule", async (req, res) => {
    const b = bookingByToken(req.params.token);
    if (b.status !== "active") throw new HttpError(409, "This booking was cancelled.");
    const { eventType } = bookingView(b);
    const start = parseInstant(req.body?.start);
    const hostRow = db.prepare("SELECT * FROM hosts WHERE id = ?").get(eventType.host_id) as Host;
    // The booking's own calendar event mustn't block moving it to an overlapping time.
    const external = (await calendarBusy(hostRow, start.subtract({ hours: 24 }), start.add({ hours: 24 }), true)).filter(
      (e) => !b.calendar_event_id || e.eventId !== b.calendar_event_id,
    );
    const flags = reminderFlags(start);
    db.exec("BEGIN IMMEDIATE");
    try {
      const ok = isSlotAvailable(
        {
          eventType,
          hostTimezone: hostRow.timezone,
          rules: rulesFor(hostRow.id),
          busy: [...busyFor(hostRow.id, b.id), ...external],
          inviteeTimezone: b.invitee_timezone,
        },
        start.toString(),
      );
      if (!ok) throw new HttpError(409, "That time is no longer available. Please pick another.");
      db.prepare(
        "UPDATE bookings SET start_utc = ?, end_utc = ?, sequence = sequence + 1, reminded_24h = ?, reminded_1h = ? WHERE id = ?",
      ).run(start.toString(), start.add({ minutes: eventType.duration }).toString(), flags.reminded_24h, flags.reminded_1h, b.id);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    await updateCalendarEvent(bookingByToken(b.token), "move");
    if (b.start_utc !== start.toString()) notify({ kind: "rescheduled", previousStart: b.start_utc }, b.token);
    res.json(bookingView(bookingByToken(b.token)));
  });

  // ---------- Host dashboard ----------

  api.get("/me", (req, res) => {
    res.json(ownerView(me(req).id));
  });

  api.put("/me", (req, res) => {
    const current = me(req);
    const body = req.body ?? {};
    const slug = requireSlug(body.slug);
    const clash = db.prepare("SELECT id FROM hosts WHERE slug = ? AND id != ?").get(slug, current.id);
    if (clash) throw new HttpError(409, "That URL is taken.");
    const email = requireEmail(body.email);
    const emailClash = db.prepare("SELECT id FROM hosts WHERE lower(email) = lower(?) AND id != ?").get(email, current.id);
    if (emailClash) throw new HttpError(409, "Another account uses that email.");
    const language = body.language ?? current.language;
    if (language !== "en" && language !== "sv") throw new HttpError(400, "Language must be en or sv.");
    const emailVia = body.email_via ?? current.email_via;
    if (emailVia !== "smtp" && emailVia !== "microsoft") throw new HttpError(400, "email_via must be smtp or microsoft.");
    const webhookUrl = String(body.webhook_url ?? current.webhook_url).trim();
    // shortcut: https-only blocks plain-http internal services, not https hosts on the server's network; add an allowlist if signup opens up.
    if (webhookUrl && !/^https:\/\/[^\s/]+/.test(webhookUrl)) throw new HttpError(400, "The webhook URL must start with https://.");
    db.prepare(
      "UPDATE hosts SET name = ?, slug = ?, email = ?, timezone = ?, welcome = ?, language = ?, email_via = ?, webhook_url = ?, webhook_secret = ? WHERE id = ?",
    ).run(
      requireText(body.name, "Name"),
      slug,
      email,
      parseTimezone(body.timezone),
      String(body.welcome ?? "").slice(0, 1000),
      language,
      emailVia,
      webhookUrl.slice(0, 500),
      String(body.webhook_secret ?? current.webhook_secret).trim().slice(0, 500),
      current.id,
    );
    res.json(ownerView(current.id));
  });

  // ---------- Calendar connection (Google or Microsoft 365) ----------

  const pendingStates = new Map<string, { provider: CalendarProviderId; hostId: number; expires: number }>();
  const providerParam = (value: string) => {
    const id = PROVIDER_IDS.find((p) => p === value);
    if (!id) throw new HttpError(404, "Unknown calendar provider.");
    return providers[id];
  };

  api.get("/calendar/:provider/connect", (req, res) => {
    const host = me(req);
    const provider = providerParam(req.params.provider);
    if (!provider.configured()) throw new HttpError(400, `${provider.id} is not configured on the server.`);
    const state = randomBytes(16).toString("hex");
    pendingStates.set(state, { provider: provider.id, hostId: host.id, expires: Date.now() + 10 * 60_000 });
    res.redirect(provider.authUrl(state));
  });

  api.get("/calendar/:provider/callback", async (req, res) => {
    const back = (params: Record<string, string>) => res.redirect(`/app/settings?${new URLSearchParams(params)}`);
    const provider = providerParam(req.params.provider);
    const state = String(req.query.state ?? "");
    const pending = pendingStates.get(state);
    pendingStates.delete(state);
    if (req.query.error) {
      return back({ calendar: "error", message: String(req.query.error_description ?? req.query.error) });
    }
    if (!pending || pending.provider !== provider.id || pending.expires < Date.now()) {
      return back({ calendar: "error", message: "The sign-in link expired. Please try again." });
    }
    try {
      const { refreshToken, email } = await provider.exchangeCode(String(req.query.code ?? ""));
      const previous = getHost(pending.hostId);
      if (previous.calendar_refresh_token && previous.calendar_provider) {
        await providers[previous.calendar_provider].revoke(previous.calendar_refresh_token);
      }
      db.prepare("UPDATE hosts SET calendar_provider = ?, calendar_refresh_token = ?, calendar_email = ? WHERE id = ?").run(
        provider.id,
        refreshToken,
        email,
        previous.id,
      );
      back({ calendar: "connected", provider: provider.id });
    } catch (err) {
      back({ calendar: "error", message: (err as Error).message });
    }
  });

  api.post("/calendar/disconnect", async (req, res) => {
    const host = me(req);
    if (host.calendar_refresh_token && host.calendar_provider) {
      await providers[host.calendar_provider].revoke(host.calendar_refresh_token);
    }
    db.prepare("UPDATE hosts SET calendar_provider = '', calendar_refresh_token = '', calendar_email = '' WHERE id = ?").run(host.id);
    res.json(ownerView(host.id));
  });

  api.get("/event-types", (req, res) => {
    res.json(db.prepare("SELECT * FROM event_types WHERE host_id = ? ORDER BY id").all(me(req).id).map(toEventType));
  });

  api.get("/event-types/:id", (req, res) => {
    res.json(ownEventType(me(req).id, req.params.id));
  });

  api.post("/event-types", (req, res) => {
    const hostId = me(req).id;
    const v = parseEventType(req.body);
    assertSlugFree(hostId, v.slug, 0);
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO event_types (host_id, title, slug, description, duration, color, location_kind, location_detail,
           active, min_notice_minutes, buffer_minutes, max_days_ahead, slot_interval, questions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(hostId, ...eventTypeValues(v));
    res.status(201).json(ownEventType(hostId, String(lastInsertRowid)));
  });

  api.put("/event-types/:id", (req, res) => {
    const hostId = me(req).id;
    const existing = ownEventType(hostId, req.params.id);
    const v = parseEventType({ ...existing, ...req.body });
    assertSlugFree(hostId, v.slug, existing.id);
    db.prepare(
      `UPDATE event_types SET title = ?, slug = ?, description = ?, duration = ?, color = ?, location_kind = ?,
         location_detail = ?, active = ?, min_notice_minutes = ?, buffer_minutes = ?, max_days_ahead = ?, slot_interval = ?,
         questions = ?
       WHERE id = ?`,
    ).run(...eventTypeValues(v), existing.id);
    res.json(ownEventType(hostId, req.params.id));
  });

  api.delete("/event-types/:id", (req, res) => {
    const existing = ownEventType(me(req).id, req.params.id);
    db.prepare("DELETE FROM event_types WHERE id = ?").run(existing.id);
    res.status(204).end();
  });

  api.get("/availability", (req, res) => {
    const host = me(req);
    res.json({ timezone: host.timezone, rules: rulesFor(host.id) });
  });

  api.put("/availability", (req, res) => {
    const hostId = me(req).id;
    const rules = Array.isArray(req.body?.rules) ? req.body.rules : null;
    if (!rules) throw new HttpError(400, "rules must be an array.");
    const parsed = rules.map((r: Partial<AvailabilityRule>) => {
      const weekday = Number(r.weekday);
      const start = Number(r.start_minute);
      const end = Number(r.end_minute);
      if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) throw new HttpError(400, "Invalid weekday.");
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 24 * 60 || end <= start) {
        throw new HttpError(400, "Each time range must end after it starts.");
      }
      return { weekday, start, end };
    });
    db.exec("BEGIN");
    db.prepare("DELETE FROM availability_rules WHERE host_id = ?").run(hostId);
    const insert = db.prepare("INSERT INTO availability_rules (host_id, weekday, start_minute, end_minute) VALUES (?, ?, ?, ?)");
    for (const r of parsed) insert.run(hostId, r.weekday, r.start, r.end);
    if (req.body?.timezone) db.prepare("UPDATE hosts SET timezone = ? WHERE id = ?").run(parseTimezone(req.body.timezone), hostId);
    db.exec("COMMIT");
    res.json({ timezone: getHost(hostId).timezone, rules: rulesFor(hostId) });
  });

  api.get("/scheduled", (req, res) => {
    const hostId = me(req).id;
    const view = String(req.query.view ?? "upcoming");
    const now = new Date().toISOString();
    const where =
      view === "past" ? "b.status = 'active' AND b.end_utc <= ?" : view === "cancelled" ? "b.status = 'cancelled' AND ? IS NOT NULL" : "b.status = 'active' AND b.end_utc > ?";
    const order = view === "upcoming" ? "ASC" : "DESC";
    const rows = db
      .prepare(
        `SELECT b.*, e.title AS event_title, e.color AS event_color, e.location_kind, e.location_detail
         FROM bookings b JOIN event_types e ON e.id = b.event_type_id
         WHERE e.host_id = ? AND ${where} ORDER BY b.start_utc ${order}`,
      )
      .all(hostId, now);
    res.json(rows);
  });

  api.post("/scheduled/:id/cancel", async (req, res) => {
    const hostId = me(req).id;
    const b = db
      .prepare("SELECT b.* FROM bookings b JOIN event_types e ON e.id = b.event_type_id WHERE b.id = ? AND e.host_id = ?")
      .get(Number(req.params.id), hostId) as Booking | undefined;
    if (!b) throw new HttpError(404, "Booking not found.");
    await cancelBooking(b, String(req.body?.reason ?? ""), "host");
    res.json({ ok: true });
  });

  api.use((_req, _res, next) => next(new HttpError(404, "Not found.")));
  api.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
    } else {
      console.error(err);
      res.status(500).json({ error: "Something went wrong." });
    }
  });

  async function cancelBooking(b: Booking, reason: string, by: "invitee" | "host") {
    if (b.status === "cancelled") return;
    db.prepare("UPDATE bookings SET status = 'cancelled', cancel_reason = ?, sequence = sequence + 1 WHERE id = ?").run(
      reason.slice(0, 1000),
      b.id,
    );
    await updateCalendarEvent(b, "delete");
    notify({ kind: "cancelled", by, reason: reason.slice(0, 1000) }, b.token);
  }

  function ownEventType(hostId: number, id: string) {
    const et = db.prepare("SELECT * FROM event_types WHERE id = ? AND host_id = ?").get(Number(id), hostId);
    if (!et) throw new HttpError(404, "Event type not found.");
    return toEventType(et);
  }

  function assertSlugFree(hostId: number, slug: string, exceptId: number) {
    const clash = db.prepare("SELECT id FROM event_types WHERE host_id = ? AND slug = ? AND id != ?").get(hostId, slug, exceptId);
    if (clash) throw new HttpError(409, "Another event type already uses that URL.");
  }

  return Object.assign(api, { sendDueReminders });
}

const toEventType = (row: unknown): EventType => {
  const r = row as Omit<EventType, "questions"> & { questions: string };
  let questions: Question[] = [];
  try {
    questions = JSON.parse(r.questions || "[]");
  } catch {}
  return { ...r, questions };
};

/** "Question: answer" lines for the calendar event and webhook. */
const answerLines = (b: Booking) =>
  [b.company && `Company: ${b.company}`, ...parseAnswers(b.answers).map((a) => `${a.label}: ${a.answer}`)].filter(Boolean).join("\n");

type EventTypeInput = Omit<EventType, "id" | "host_id">;

function parseEventType(body: Record<string, unknown> | undefined): EventTypeInput {
  const b = body ?? {};
  const kinds = ["online_meeting", "video", "phone", "in_person"] as const;
  const kind = kinds.find((k) => k === b.location_kind);
  if (!kind) throw new HttpError(400, "Choose a location.");
  const color = String(b.color ?? "");
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new HttpError(400, "Color must be a hex value like #8247f5.");
  return {
    title: requireText(b.title, "Event name"),
    slug: requireSlug(b.slug),
    description: String(b.description ?? "").slice(0, 2000),
    duration: intInRange(b.duration, "Duration", 5, 720),
    color,
    location_kind: kind,
    location_detail: String(b.location_detail ?? "").slice(0, 300),
    active: b.active === false || b.active === 0 ? 0 : 1,
    min_notice_minutes: intInRange(b.min_notice_minutes ?? 240, "Minimum notice", 0, 60 * 24 * 30),
    buffer_minutes: intInRange(b.buffer_minutes ?? 0, "Buffer", 0, 240),
    max_days_ahead: intInRange(b.max_days_ahead ?? 60, "Booking window", 1, 365),
    slot_interval: intInRange(b.slot_interval ?? 30, "Start time increment", 5, 240),
    questions: parseQuestions(b.questions),
  };
}

function eventTypeValues(v: EventTypeInput) {
  return [
    v.title,
    v.slug,
    v.description,
    v.duration,
    v.color,
    v.location_kind,
    v.location_detail,
    v.active,
    v.min_notice_minutes,
    v.buffer_minutes,
    v.max_days_ahead,
    v.slot_interval,
    JSON.stringify(v.questions),
  ] as const;
}

function parseQuestions(value: unknown): Question[] {
  const list = Array.isArray(value) ? value : [];
  if (list.length > 10) throw new HttpError(400, "An event type can have at most 10 questions.");
  const seen = new Set<string>();
  return list.map((q: Partial<Question>, i) => {
    let id = String(q?.id ?? "");
    if (!/^[a-z0-9-]{1,40}$/i.test(id) || seen.has(id)) id = `q${i}`;
    seen.add(id);
    return { id, label: requireText(q?.label, "Question"), required: !!q?.required };
  });
}

function publicHost(h: Host) {
  const meeting = h.calendar_refresh_token ? h.calendar_provider : "";
  return { name: h.name, slug: h.slug, timezone: h.timezone, welcome: h.welcome, language: h.language, meeting_provider: meeting };
}

function requireText(value: unknown, label: string) {
  const s = String(value ?? "").trim();
  if (!s) throw new HttpError(400, `${label} is required.`);
  return s.slice(0, 200);
}

function requireEmail(value: unknown) {
  const s = String(value ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new HttpError(400, "Enter a valid email address.");
  return s.slice(0, 200);
}

function requireSlug(value: unknown) {
  const s = String(value ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(s)) throw new HttpError(400, "URLs may contain lowercase letters, numbers and dashes.");
  if (["api", "app", "booking", "assets", "login", "signup", "forgot", "reset"].includes(s)) throw new HttpError(400, "That URL is reserved.");
  return s;
}

function intInRange(value: unknown, label: string, min: number, max: number) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be between ${min} and ${max}.`);
  return n;
}

function parseTimezone(value: unknown) {
  const tz = String(value ?? "");
  try {
    Temporal.Now.zonedDateTimeISO(tz);
    return tz;
  } catch {
    throw new HttpError(400, "Unknown time zone.");
  }
}

function parseMonth(value: unknown) {
  try {
    return Temporal.PlainYearMonth.from(String(value ?? ""));
  } catch {
    throw new HttpError(400, "month must look like 2026-10.");
  }
}

function parseInstant(value: unknown) {
  try {
    return Temporal.Instant.from(String(value ?? ""));
  } catch {
    throw new HttpError(400, "Invalid start time.");
  }
}
