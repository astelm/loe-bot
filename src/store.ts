import type { DaySchedule, Interval } from "./loe.js";
import type { Option } from "./yasno.js";

export type City = "lviv" | "kyiv";
export const CITIES: City[] = ["lviv", "kyiv"];

export interface Subscriber {
  chatId: string;
  city: City;
  group: string;
  /** Kyiv only: the address the group was found by. */
  address: string | null;
  /** What we last told this user, per date: date -> intervals for their group. */
  lastSent: Record<string, Interval[]>;
}

/** The schedules from the last fetch, so commands can answer without asking again. */
export interface Latest {
  at: number;
  days: DaySchedule[];
  /** Some messages about these schedules are still to be sent. */
  retry?: boolean;
}

/** Where a chat is in the Kyiv address dialog. */
export type Pending =
  | { step: "street" }
  | { step: "pickStreet"; options: Option[] }
  | { step: "house"; street: Option }
  | { step: "pickHouse"; street: Option; options: Option[] };

// One statement per line: /setup runs it with DB.exec.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS subscribers (chat_id TEXT PRIMARY KEY, grp TEXT NOT NULL, last_sent TEXT NOT NULL DEFAULT '{}', city TEXT NOT NULL DEFAULT 'lviv', address TEXT);
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS pending (chat_id TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS addresses (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, city TEXT NOT NULL, grp TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', used_at INTEGER NOT NULL DEFAULT 0, UNIQUE (chat_id, city, grp, address));
`;

// Changes after the first release. /setup runs each and ignores "duplicate column".
export const MIGRATIONS = [
  "ALTER TABLE subscribers ADD COLUMN city TEXT NOT NULL DEFAULT 'lviv'",
  "ALTER TABLE subscribers ADD COLUMN address TEXT",
  "DROP TABLE IF EXISTS kyiv_streets", // DTEK addresses, before Kyiv moved to Yasno
  // Everyone's current choice goes into their saved list. Already saved ones are skipped.
  "INSERT OR IGNORE INTO addresses (chat_id, city, grp, address) SELECT chat_id, city, grp, COALESCE(address, '') FROM subscribers",
];

interface Row {
  chat_id: string;
  grp: string;
  last_sent: string;
  city: City;
  address: string | null;
}

const toSubscriber = (r: Row): Subscriber => ({
  chatId: r.chat_id, city: r.city, group: r.grp, address: r.address, lastSent: JSON.parse(r.last_sent),
});

export async function getSubscriber(db: D1Database, chatId: string): Promise<Subscriber | null> {
  const row = await db.prepare("SELECT * FROM subscribers WHERE chat_id = ?").bind(chatId).first<Row>();
  return row && toSubscriber(row);
}

export async function allSubscribers(db: D1Database, city?: City): Promise<Subscriber[]> {
  const stmt = city
    ? db.prepare("SELECT * FROM subscribers WHERE city = ?").bind(city)
    : db.prepare("SELECT * FROM subscribers");
  const { results } = await stmt.all<Row>();
  return results.map(toSubscriber);
}

export function saveSubscriber(db: D1Database, sub: Subscriber): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO subscribers (chat_id, grp, last_sent, city, address) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(chat_id) DO UPDATE SET grp = excluded.grp, last_sent = excluded.last_sent, " +
        "city = excluded.city, address = excluded.address",
    )
    .bind(sub.chatId, sub.group, JSON.stringify(sub.lastSent), sub.city, sub.address);
}

export function removeSubscriber(db: D1Database, chatId: string): D1PreparedStatement {
  return db.prepare("DELETE FROM subscribers WHERE chat_id = ?").bind(chatId);
}

// Lviv keeps the key it had before Kyiv was added.
const latestKey = (city: City) => (city === "lviv" ? "latest" : `latest:${city}`);

export async function getLatest(db: D1Database, city: City): Promise<Latest | null> {
  const row = await db.prepare("SELECT value FROM state WHERE key = ?").bind(latestKey(city)).first<{ value: string }>();
  return row ? JSON.parse(row.value) : null;
}

export function saveLatest(db: D1Database, city: City, latest: Latest): D1PreparedStatement {
  return db
    .prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(latestKey(city), JSON.stringify(latest));
}

export async function getPending(db: D1Database, chatId: string): Promise<Pending | null> {
  const row = await db.prepare("SELECT data FROM pending WHERE chat_id = ?").bind(chatId).first<{ data: string }>();
  return row ? JSON.parse(row.data) : null;
}

export function setPending(db: D1Database, chatId: string, pending: Pending | null): D1PreparedStatement {
  return pending
    ? db.prepare("INSERT INTO pending (chat_id, data) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET data = excluded.data")
      .bind(chatId, JSON.stringify(pending))
    : db.prepare("DELETE FROM pending WHERE chat_id = ?").bind(chatId);
}

// ---------- Saved addresses ----------

/** Most addresses (or Lviv groups) a chat keeps; the least recently used go first. */
export const MAX_SAVED = 10;

/** A city and group (and in Kyiv, the address) a chat has picked before. */
export interface Saved {
  id: number;
  city: City;
  group: string;
  address: string | null;
}

interface SavedRow { id: number; city: City; grp: string; address: string }

export async function savedAddresses(db: D1Database, chatId: string): Promise<Saved[]> {
  const { results } = await db.prepare("SELECT id, city, grp, address FROM addresses WHERE chat_id = ? ORDER BY id")
    .bind(chatId).all<SavedRow>();
  return results.map((r) => ({ id: r.id, city: r.city, group: r.grp, address: r.address || null }));
}

/** Adds to the chat's list, or marks an existing entry as just used; then trims the list to MAX_SAVED. */
export function saveAddress(db: D1Database, chatId: string, s: Omit<Saved, "id">, now: number): D1PreparedStatement[] {
  return [
    db.prepare(
      "INSERT INTO addresses (chat_id, city, grp, address, used_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(chat_id, city, grp, address) DO UPDATE SET used_at = excluded.used_at",
    ).bind(chatId, s.city, s.group, s.address ?? "", now),
    db.prepare(
      "DELETE FROM addresses WHERE chat_id = ? AND id NOT IN " +
        "(SELECT id FROM addresses WHERE chat_id = ? ORDER BY used_at DESC, id DESC LIMIT ?)",
    ).bind(chatId, chatId, MAX_SAVED),
  ];
}

export function removeAddress(db: D1Database, chatId: string, id: number): D1PreparedStatement {
  return db.prepare("DELETE FROM addresses WHERE chat_id = ? AND id = ?").bind(chatId, id);
}
