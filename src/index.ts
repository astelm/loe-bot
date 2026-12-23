import { handleUpdate, runPoll, send, telegram, type Env, type Update } from "./bot.js";
import { runReminders } from "./reminders.js";
import { MIGRATIONS, SCHEMA, type City } from "./store.js";

// Must match the crons in wrangler.toml. All three run every minute; they're
// written differently so each is its own run with its own budget of outgoing requests.
export const POLL_CRON = "*/1 * * * *";
export const KYIV_CRON = "0-59 * * * *";
// Each city is checked at the start of its minute and again this much later.
const SECOND_CHECK_MS = 30_000;

/** Two checks a minute: one now, one SECOND_CHECK_MS after the scheduled time. */
async function pollTwice(env: Env, city: City, scheduledTime: number): Promise<void> {
  console.log(`poll: ${await runPoll(env, { city })}`);
  await new Promise((r) => setTimeout(r, Math.max(0, scheduledTime + SECOND_CHECK_MS - Date.now())));
  console.log(`poll: ${await runPoll(env, { city })}`);
}

/** Creates missing tables and applies migrations. Safe to run again. */
async function setupDb(env: Env): Promise<void> {
  // One statement at a time: a multi-statement exec in production didn't create the addresses table.
  for (const sql of SCHEMA.trim().split("\n")) await env.DB.prepare(sql).run();
  for (const sql of MIGRATIONS) {
    await env.DB.exec(sql).catch(() => {}); // the column already exists
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Telegram delivers every message and button press here, instantly.
    if (request.method === "POST" && url.pathname === "/telegram") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update = (await request.json().catch(() => ({}))) as Update;
      try {
        try {
          await handleUpdate(env, update);
        } catch (err) {
          // A table added in a new release that /setup didn't create: create it and try once more.
          if (!/no such table/i.test(String((err as Error).message))) throw err;
          await setupDb(env);
          await handleUpdate(env, update);
        }
      } catch (err) {
        // Answer 200 anyway so Telegram doesn't redeliver the same update forever.
        console.log(`update failed: ${(err as Error).stack ?? err}`);
        // Say so in the chat rather than stay silent.
        const chat = update.callback_query?.message?.chat ?? update.message?.chat;
        const reason = String((err as Error).message ?? err).slice(0, 300).replace(/&/g, "&amp;").replace(/</g, "&lt;");
        if (chat) await send(env, String(chat.id), `⚠️ Щось пішло не так: <code>${reason}</code>`).catch(() => {});
      }
      return new Response("ok");
    }

    const authorized = request.headers.get("Authorization") === `Bearer ${env.WEBHOOK_SECRET}`;

    // Called by the deploy workflow: creates tables, points Telegram at this worker.
    if (request.method === "POST" && url.pathname === "/setup") {
      if (!authorized) return new Response("forbidden", { status: 403 });
      await setupDb(env);
      await telegram(env, "setWebhook", {
        url: `${url.origin}/telegram`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
      });
      // A list for a narrower scope or a language takes priority over the default one, so a
      // leftover one would hide new commands. Drop them all and keep only the default list.
      for (const type of ["default", "all_private_chats", "all_group_chats", "all_chat_administrators"]) {
        for (const language_code of ["", "uk", "ru", "en"]) {
          if (type === "default" && !language_code) continue;
          await telegram(env, "deleteMyCommands", { scope: { type }, language_code }).catch(() => {});
        }
      }
      await telegram(env, "setMyCommands", {
        commands: [
          { command: "now", description: "Поточний графік" },
          { command: "city", description: "Обрати місто" },
          { command: "group", description: "Змінити групу або адресу" },
          { command: "addresses", description: "Збережені адреси" },
          { command: "stop", description: "Вимкнути сповіщення" },
        ],
      });
      return Response.json({ ok: true, webhook: `${url.origin}/telegram` });
    }

    return new Response("loe-bot is running");
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (event.cron === POLL_CRON) {
      // Every 30 seconds: check the Lviv schedule and send changes.
      ctx.waitUntil(pollTwice(env, "lviv", event.scheduledTime));
    } else if (event.cron === KYIV_CRON) {
      // The same for Kyiv.
      ctx.waitUntil(pollTwice(env, "kyiv", event.scheduledTime));
    } else {
      // Every minute: remind about outages starting soon.
      ctx.waitUntil(runReminders(env).then((r) => console.log(`reminders: ${r}`)));
    }
  },
} satisfies ExportedHandler<Env>;
