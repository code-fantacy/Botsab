import { Knex } from "knex";

// Deleting our messages from the WhatsApp Web page.
// wa_messages.hidden_at: "Delete for me" (gone from Botsab and the phone; the other side still has it).
// chat_logs.deleted_at / deleted_via: "Delete for everyone"; the log keeps the original text.
// Idempotent, like 012-015, so a rollback and redeploy keep the data.
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasColumn("wa_messages", "hidden_at"))) {
    await knex.schema.alterTable("wa_messages", (t) => {
      t.timestamp("hidden_at", { useTz: true }).nullable();
    });
  }
  const hasDeletedAt = await knex.schema.hasColumn("chat_logs", "deleted_at");
  const hasDeletedVia = await knex.schema.hasColumn("chat_logs", "deleted_via");
  if (!hasDeletedAt || !hasDeletedVia) {
    await knex.schema.alterTable("chat_logs", (t) => {
      if (!hasDeletedAt) t.timestamp("deleted_at", { useTz: true }).nullable();
      if (!hasDeletedVia) t.string("deleted_via", 16).nullable();
    });
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("wa_messages", (t) => {
    t.dropColumn("hidden_at");
  });
  await knex.schema.alterTable("chat_logs", (t) => {
    t.dropColumn("deleted_at");
    t.dropColumn("deleted_via");
  });
}
