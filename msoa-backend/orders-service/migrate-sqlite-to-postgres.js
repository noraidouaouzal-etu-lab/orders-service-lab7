require("dotenv").config();

const path = require("path");
const SQLite = require("better-sqlite3");
const { Client } = require("pg");

const sqlitePath = path.join(
  __dirname,
  "..",
  "msoa_sqlite_databases",
  "orders",
  "orders.db"
);

const pgConfig = {
  host: process.env.PGHOST || "127.0.0.1",
  port: Number(process.env.PGPORT || 5433),
  database: process.env.PGDATABASE || "orders_db",
  user: process.env.PGUSER || "orders_user",
  password: process.env.PGPASSWORD
};

async function migrate() {
  if (!pgConfig.password) {
    throw new Error("PGPASSWORD is missing. Set it in your environment first.");
  }

  const source = new SQLite(sqlitePath, { readonly: true });
  const target = new Client(pgConfig);

  try {
    const orders = source.prepare("SELECT * FROM orders").all();
    const items = source.prepare("SELECT * FROM order_items").all();
    const events = source.prepare("SELECT * FROM outbox_events").all();

    console.log("SQLite source counts:", {
      orders: orders.length,
      order_items: items.length,
      outbox_events: events.length
    });

    await target.connect();
    await target.query("BEGIN");

    const existing = await target.query(`
      SELECT
        (SELECT COUNT(*) FROM orders) AS orders,
        (SELECT COUNT(*) FROM order_items) AS order_items,
        (SELECT COUNT(*) FROM outbox_events) AS outbox_events
    `);

    if (
      Number(existing.rows[0].orders) !== 0 ||
      Number(existing.rows[0].order_items) !== 0 ||
      Number(existing.rows[0].outbox_events) !== 0
    ) {
      throw new Error("Target PostgreSQL tables are not empty. Migration cancelled.");
    }

    for (const order of orders) {
      await target.query(
        `INSERT INTO orders
         (id, user_id, customer_name, customer_address, customer_city, total, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          order.id, order.user_id, order.customer_name,
          order.customer_address, order.customer_city,
          order.total, order.status, order.created_at
        ]
      );
    }

    for (const item of items) {
      await target.query(
        `INSERT INTO order_items
         (id, order_id, product_id, name, price, quantity)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          item.id, item.order_id, item.product_id,
          item.name, item.price, item.quantity
        ]
      );
    }

    for (const event of events) {
      await target.query(
        `INSERT INTO outbox_events
         (event_id, event_type, aggregate_id, topic, message_key,
          payload, status, attempts, last_error, created_at, published_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          event.event_id, event.event_type, event.aggregate_id,
          event.topic, event.message_key, event.payload,
          event.status, event.attempts, event.last_error,
          event.created_at, event.published_at
        ]
      );
    }

    if (items.length > 0) {
      await target.query(`
        SELECT setval(
          pg_get_serial_sequence('order_items', 'id'),
          (SELECT MAX(id) FROM order_items),
          true
        )
      `);
    }

    await target.query("COMMIT");

    console.log("Migration committed successfully.");
    console.log("Migrated:", {
      orders: orders.length,
      order_items: items.length,
      outbox_events: events.length
    });
  } catch (error) {
    if (target._connected) {
      await target.query("ROLLBACK").catch(() => {});
    }
    console.error("Migration failed:", error.message);
    process.exitCode = 1;
  } finally {
    source.close();
    await target.end().catch(() => {});
  }
}

migrate();
