import { Knex } from "knex";

// WhatsApp Web: when our 1:1 messages were delivered and read, for Message info.
// Idempotent, like 012 and 013, so a rollback and redeploy keep the data.
export async function up(knex: Knex): Promise<void> {
  const hasDelivered = await knex.schema.hasColumn("wa_messages", "delivered_at");
  const hasRead = await knex.schema.hasColumn("wa_messages", "read_at");
  if (hasDelivered && hasRead) return;
  await knex.schema.alterTable("wa_messages", (t) => {
    if (!hasDelivered) t.timestamp("delivered_at", { useTz: true }).nullable();
    if (!hasRead) t.timestamp("read_at", { useTz: true }).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable("wa_messages", (t) => {
    t.dropColumn("delivered_at");
    t.dropColumn("read_at");
  });
}
