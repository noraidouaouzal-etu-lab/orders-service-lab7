PRAGMA foreign_keys = ON;
CREATE TABLE orders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, customer_name TEXT NOT NULL, customer_address TEXT NOT NULL, customer_city TEXT NOT NULL, total REAL NOT NULL CHECK(total >= 0), status TEXT NOT NULL CHECK(status IN ('PENDING_PAYMENT','PAID','SHIPPED','DELIVERED','CANCELLED')), created_at TEXT NOT NULL);
CREATE TABLE order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL REFERENCES orders(id), product_id INTEGER NOT NULL, name TEXT NOT NULL, price REAL NOT NULL CHECK(price >= 0), quantity INTEGER NOT NULL CHECK(quantity > 0));

CREATE TABLE IF NOT EXISTS outbox_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    aggregate_id TEXT NOT NULL,
    topic TEXT NOT NULL DEFAULT 'orders.events',
    message_key TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'PUBLISHED')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    published_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
ON outbox_events(status, created_at);
