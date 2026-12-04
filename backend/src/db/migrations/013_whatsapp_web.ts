import { Knex } from "knex";

// WhatsApp Web: every chat message the paired phone sends or receives from the
// moment this feature is deployed (no history sync), so the web UI can show the
// conversations. Read receipts are never sent for anything stored here.
//
// Safe to run again over existing tables, like 012: a rollback removes only
// this migration's knex_migrations row and keeps the data.
export async function up(knex: Knex): Promise<void> {
  if (await knex.schema.hasTable("wa_chats")) return;

  await knex.schema.createTable("wa_chats", (t) => {
    t.string("instance_id", 150).notNullable();
    t.string("jid", 150).notNullable();
    t.boolean("is_group").notNullable().defaultTo(false);
    t.string("name", 200).nullable();
    // Unread count kept by Botsab only (opening a chat here never tells WhatsApp)
    t.integer("unread_count").notNullable().defaultTo(0);
    t.timestamp("last_message_at", { useTz: true }).nullable();
    t.timestamp("updated_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.primary(["instance_id", "jid"]);
  });
  await knex.schema.table("wa_chats", (t) => t.index(["instance_id", "last_message_at"]));

  await knex.schema.createTable("wa_messages", (t) => {
    t.uuid("id").primary().defaultTo(knex.raw("gen_random_uuid()"));
    t.string("instance_id", 150).notNullable();
    t.string("chat_jid", 150).notNullable();
    t.string("wa_id", 100).notNullable();
    t.boolean("from_me").notNullable().defaultTo(false);
    t.string("sender_jid", 150).nullable();
    t.string("sender_name", 200).nullable();
    t.timestamp("ts", { useTz: true }).notNullable();
    // text | image | video | audio | voice | document | sticker | location | contact | poll | deleted | other
    t.string("msg_type", 20).notNullable();
    t.text("text").nullable();
    // { mimetype, fileName, size, seconds, width, height }
    t.jsonb("media").nullable();
    // Small JPEG preview WhatsApp sends with images and videos (base64)
    t.text("thumb").nullable();
    // The message content (protobuf as JSON), kept for media so the file can be downloaded on demand
    t.jsonb("raw").nullable();
    t.string("participant", 150).nullable();
    // Our own messages only: pending | sent | delivered | read
    t.string("status", 20).nullable();
    t.integer("group_size").nullable();
    t.boolean("edited").notNullable().defaultTo(false);
    t.timestamp("created_at", { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(["instance_id", "wa_id", "chat_jid"]);
  });
  await knex.schema.table("wa_messages", (t) => {
    t.index(["instance_id", "chat_jid", "ts"]);
    t.index(["instance_id", "wa_id"]);
    t.index(["ts"]);
  });

  // Per-member receipts of our own group messages
  await knex.schema.createTable("wa_message_receipts", (t) => {
    t.uuid("message_id").notNullable().references("id").inTable("wa_messages").onDelete("CASCADE");
    t.string("participant_jid", 150).notNullable();
    t.timestamp("delivered_at", { useTz: true }).nullable();
    t.timestamp("read_at", { useTz: true }).nullable();
    t.primary(["message_id", "participant_jid"]);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists("wa_message_receipts");
  await knex.schema.dropTableIfExists("wa_messages");
  await knex.schema.dropTableIfExists("wa_chats");
}
