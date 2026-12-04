import { Knex } from "knex";

// Phone offline alerts: per instance, when its phone (the primary device) was
// last seen online, the alert settings, and what was already sent in the
// current offline period. Idempotent, like 012-014, so a rollback and redeploy
// keep the data.
export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable("phone_watch")) return;
  await knex.schema.createTable("phone_watch", (t) => {
    t.string("instance_id", 150).primary();
    // Status
    t.timestamp("watch_started_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("last_seen_at", { useTz: true }).nullable();
    // The ping waiting for the phone's answer (null = answered)
    t.timestamp("probe_sent_at", { useTz: true }).nullable();
    // Sent in the current offline period (cleared when the phone is back)
    t.timestamp("offline_alert_at", { useTz: true }).nullable();
    t.string("reminder_date", 10).nullable(); // local YYYY-MM-DD of the last daily reminder
    t.timestamp("reminder_at", { useTz: true }).nullable();
    t.integer("reminder_day").nullable();
    // The last alert sent, for the instance card
    t.timestamp("last_alert_at", { useTz: true }).nullable();
    t.string("last_alert_kind", 20).nullable(); // offline | reminder | back | test
    t.string("last_alert_to", 300).nullable();
    // Settings
    t.boolean("alert_enabled").notNullable().defaultTo(false);
    t.string("alert_phones", 300).notNullable().defaultTo("");
    t.boolean("offline_enabled").notNullable().defaultTo(true);
    t.integer("offline_hours").notNullable().defaultTo(3);
    t.boolean("daily_enabled").notNullable().defaultTo(true);
    t.string("daily_time", 5).notNullable().defaultTo("10:00");
    t.boolean("back_enabled").notNullable().defaultTo(true);
    t.timestamp("updated_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("phone_watch");
}
