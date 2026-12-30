require("dotenv").config();

const path = require("path");

if (process.env.ORDERS_DB_PATH) {
  const Database = require("better-sqlite3");

  const db = new Database(process.env.ORDERS_DB_PATH);
  db.pragma("foreign_keys = ON");

  db.isPostgres = false;

  console.log("Orders database connected: SQLite (test mode).");

  module.exports = db;
} else {
  const { Pool } = require("pg");

  const pool = new Pool({
    host: process.env.PGHOST || "127.0.0.1",
    port: Number(process.env.PGPORT || 5433),
    database: process.env.PGDATABASE || "orders_db",
    user: process.env.PGUSER || "orders_user",
    password: process.env.PGPASSWORD,
    max: Number(process.env.PGPOOL_MAX || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });

  pool.isPostgres = true;

  pool.on("error", (error) => {
    console.error("[Orders PostgreSQL] Idle client error:", error.message);
  });

  console.log("Orders database configured: PostgreSQL.");

  module.exports = pool;
}
