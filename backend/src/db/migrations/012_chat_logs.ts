import { Knex } from "knex";

// Chat Logs: every outgoing message sent through Botsab (API, web UI,
// campaigns, MCP), with its delivery and read receipts.
//
// Safe to run again over existing tables: a rollback to an older image
// (deploy/botsab-rollback) removes only this migration's knex_migrations row,
// so the logs survive and a later redeploy picks the same tables up.
export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable("chat_logs")) return;
  await knex.schema.createTable("chat_logs", (t) => {
    t.uuid("id").primary().defaultTo(knex.raw("gen_random_uuid()"));
    // No foreign keys to instances/users: the history outlives a deleted
    // instance or user and is only removed by the retention cleanup
    t.string("instance_id", 150).notNullable();
    t.uuid("user_id").nullable();
    t.uuid("api_key_id").nullable();
    t.string("source", 20).notNullable(); // api | ui | campaign | mcp | other
    t.string("source_detail", 200).nullable();
    t.string("to_jid", 150).notNullable();
    t.string("to_name", 200).nullable();
    t.boolean("is_group").notNullable().defaultTo(false);
    t.integer("group_size").nullable();
    t.string("msg_type", 20).notNullable();
    t.text("content").nullable();
    t.string("media_name", 300).nullable();
    t.string("wa_message_id", 100).nullable();
    t.string("status", 20).notNullable(); // failed | sent | delivered | read
    t.text("error").nullable();
    t.integer("delivered_count").notNullable().defaultTo(0);
    t.integer("read_count").notNullable().defaultTo(0);
    t.timestamp("sent_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp("delivered_at", { useTz: true }).nullable();
    t.timestamp("read_at", { useTz: true }).nullable();
  });

  await knex.schema.table("chat_logs", (t) => {
    t.index(["sent_at"]);
    t.index(["instance_id", "wa_message_id"]);
  });

  // Per-member receipts for group messages
  await knex.schema.createTable("chat_log_receipts", (t) => {
    t.uuid("log_id").notNullable().references("id").inTable("chat_logs").onDelete("CASCADE");
    t.string("participant_jid", 150).notNullable();
    t.timestamp("delivered_at", { useTz: true }).nullable();
    t.timestamp("read_at", { useTz: true }).nullable();
    t.primary(["log_id", "participant_jid"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("chat_log_receipts");
  await knex.schema.dropTableIfExists("chat_logs");
}
