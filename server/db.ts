import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";

export type Host = {
  id: number;
  name: string;
  slug: string;
  email: string;
  timezone: string;
  welcome: string;
  language: Language;
  /** Connected calendar account; '' when none. Only one provider is connected at a time. */
  calendar_provider: CalendarProviderId | "";
  calendar_refresh_token: string;
  calendar_email: string;
  /** How notification emails are delivered. */
  email_via: "smtp" | "microsoft";
  /** scrypt "salt:hash" in hex; '' means the account can't log in yet. */
  password_hash: string;
  /** sha256 of the outstanding password reset token, and when it expires (ISO). */
  reset_hash: string;
  reset_expires: string;
  /** Posts every new booking here (e.g. the MGX control panel); '' is off. */
  webhook_url: string;
  /** Sent as "Authorization: Bearer …" to the webhook. */
  webhook_secret: string;
};

export type Language = "en" | "sv";
export type CalendarProviderId = "google" | "microsoft";

/** online_meeting: a Google Meet or Teams link from the connected calendar. */
export type LocationKind = "online_meeting" | "video" | "phone" | "in_person";

export type EventType = {
  id: number;
  host_id: number;
  title: string;
  slug: string;
  description: string;
  duration: number;
  color: string;
  location_kind: LocationKind;
  location_detail: string;
  active: number;
  min_notice_minutes: number;
  buffer_minutes: number;
  max_days_ahead: number;
  slot_interval: number;
  /** Extra questions on the booking form. Stored as JSON text in the database. */
  questions: Question[];
};

export type Question = { id: string; label: string; required: boolean };
/** A question as it was worded when the invitee answered it. */
export type Answer = { label: string; answer: string };

/** Weekly recurring window in the host's time zone. weekday: 1 = Monday ... 7 = Sunday (ISO). */
export type AvailabilityRule = {
  id: number;
  host_id: number;
  weekday: number;
  start_minute: number;
  end_minute: number;
};

export type Booking = {
  id: number;
  token: string;
  event_type_id: number;
  start_utc: string;
  end_utc: string;
  invitee_name: string;
  invitee_email: string;
  invitee_timezone: string;
  /** Optional company name the invitee entered. */
  company: string;
  notes: string;
  status: "active" | "cancelled";
  cancel_reason: string;
  created_at: string;
  meeting_url: string;
  calendar_provider: CalendarProviderId | "";
  calendar_event_id: string;
  /** Bumped on every change so calendar clients replace the earlier invite. */
  sequence: number;
  /** Answers to the event type's questions, as JSON text. */
  answers: string;
  /** 1 once the 24-hour / 1-hour reminder has gone out (or was skipped); reset on reschedule. */
  reminded_24h: number;
  reminded_1h: number;
};

export function openDatabase(file = process.env.DB_PATH ?? "data/cadence.db"): DatabaseSync {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS hosts (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL,
      timezone TEXT NOT NULL,
      welcome TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS event_types (
      id INTEGER PRIMARY KEY,
      host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      slug TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      duration INTEGER NOT NULL,
      color TEXT NOT NULL,
      location_kind TEXT NOT NULL DEFAULT 'video',
      location_detail TEXT NOT NULL DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1,
      min_notice_minutes INTEGER NOT NULL DEFAULT 240,
      buffer_minutes INTEGER NOT NULL DEFAULT 0,
      max_days_ahead INTEGER NOT NULL DEFAULT 60,
      slot_interval INTEGER NOT NULL DEFAULT 30,
      UNIQUE (host_id, slug)
    );

    CREATE TABLE IF NOT EXISTS availability_rules (
      id INTEGER PRIMARY KEY,
      host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
      weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
      start_minute INTEGER NOT NULL,
      end_minute INTEGER NOT NULL CHECK (end_minute > start_minute)
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY,
      token TEXT NOT NULL UNIQUE,
      event_type_id INTEGER NOT NULL REFERENCES event_types(id) ON DELETE CASCADE,
      start_utc TEXT NOT NULL,
      end_utc TEXT NOT NULL,
      invitee_name TEXT NOT NULL,
      invitee_email TEXT NOT NULL,
      invitee_timezone TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      cancel_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bookings_start ON bookings (start_utc);

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      host_id INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
      expires TEXT NOT NULL
    );
  `);
  renameColumns(db, "hosts", { google_refresh_token: "calendar_refresh_token", google_email: "calendar_email" });
  addMissingColumns(db, "hosts", {
    language: "TEXT NOT NULL DEFAULT 'en'",
    calendar_provider: "TEXT NOT NULL DEFAULT ''",
    calendar_refresh_token: "TEXT NOT NULL DEFAULT ''",
    calendar_email: "TEXT NOT NULL DEFAULT ''",
    email_via: "TEXT NOT NULL DEFAULT 'smtp'",
    password_hash: "TEXT NOT NULL DEFAULT ''",
    reset_hash: "TEXT NOT NULL DEFAULT ''",
    reset_expires: "TEXT NOT NULL DEFAULT ''",
    webhook_url: "TEXT NOT NULL DEFAULT ''",
    webhook_secret: "TEXT NOT NULL DEFAULT ''",
  });
  addMissingColumns(db, "event_types", { questions: "TEXT NOT NULL DEFAULT '[]'" });
  db.exec("UPDATE hosts SET calendar_provider = 'google' WHERE calendar_provider = '' AND calendar_refresh_token != ''");
  renameColumns(db, "bookings", { meet_url: "meeting_url", google_event_id: "calendar_event_id" });
  addMissingColumns(db, "bookings", {
    meeting_url: "TEXT NOT NULL DEFAULT ''",
    calendar_provider: "TEXT NOT NULL DEFAULT ''",
    calendar_event_id: "TEXT NOT NULL DEFAULT ''",
    sequence: "INTEGER NOT NULL DEFAULT 0",
    company: "TEXT NOT NULL DEFAULT ''",
    answers: "TEXT NOT NULL DEFAULT '[]'",
    // Existing bookings count as reminded so an upgrade doesn't send a burst of late reminders.
    reminded_24h: "INTEGER NOT NULL DEFAULT 1",
    reminded_1h: "INTEGER NOT NULL DEFAULT 1",
  });
  db.exec("UPDATE bookings SET calendar_provider = 'google' WHERE calendar_provider = '' AND calendar_event_id != ''");
  db.exec("UPDATE event_types SET location_kind = 'online_meeting' WHERE location_kind = 'google_meet'");
  seed(db);
  return db;
}

// Lightweight migrations: databases created by older versions get the new columns.
const columnsOf = (db: DatabaseSync, table: string) =>
  new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));

function addMissingColumns(db: DatabaseSync, table: string, columns: Record<string, string>) {
  const existing = columnsOf(db, table);
  for (const [name, definition] of Object.entries(columns)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

function renameColumns(db: DatabaseSync, table: string, renames: Record<string, string>) {
  const existing = columnsOf(db, table);
  for (const [from, to] of Object.entries(renames)) {
    if (existing.has(from) && !existing.has(to)) db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
  }
}

function seed(db: DatabaseSync) {
  const existing = db.prepare("SELECT COUNT(*) AS n FROM hosts").get() as { n: number };
  if (existing.n > 0) return;

  db.prepare(
    "INSERT INTO hosts (id, name, slug, email, timezone, welcome) VALUES (1, ?, ?, ?, ?, ?)",
  ).run(
    "Kim Lidberg",
    "kim",
    "kim@example.com",
    "Europe/Stockholm",
    "Welcome to my scheduling page. Pick an event type below to add a meeting to my calendar.",
  );

  const insertEvent = db.prepare(`
    INSERT INTO event_types (host_id, title, slug, description, duration, color, location_kind, location_detail)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertEvent.run("15 Minute Meeting", "15min", "A quick intro call.", 15, "#f5c518", "online_meeting", "");
  insertEvent.run("60 Minute Consultation", "60min", "An in-depth working session.", 60, "#0ae8f0", "phone", "I'll call the number you provide");
  addStarterSetup(db, 1, "en");
}

/** What every new account starts with: one 30-minute event type and weekdays 9–17. */
export function addStarterSetup(db: DatabaseSync, hostId: number, language: Language) {
  const sv = language === "sv";
  db.prepare(
    `INSERT INTO event_types (host_id, title, slug, description, duration, color, location_kind, location_detail)
     VALUES (?, ?, '30min', ?, 30, '#8247f5', 'online_meeting', '')`,
  ).run(hostId, sv ? "30 minuters möte" : "30 Minute Meeting", sv ? "Vi går igenom ditt ärende." : "Let's talk through your project.");
  const insertRule = db.prepare("INSERT INTO availability_rules (host_id, weekday, start_minute, end_minute) VALUES (?, ?, ?, ?)");
  for (let weekday = 1; weekday <= 5; weekday++) insertRule.run(hostId, weekday, 9 * 60, 17 * 60);
}
