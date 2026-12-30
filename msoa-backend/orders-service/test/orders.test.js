process.env.INVENTORY_TRANSPORT = "rest";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const crypto = require("node:crypto");

const testKeys = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

function createTestToken(userId, role = "CUSTOMER", overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: "msoa-auth",
    aud: "msoa-api",
    sub: userId,
    user_id: userId,
    role,
    token_type: "access",
    iat: now,
    exp: now + 1800,
    jti: crypto.randomUUID(),
    ...overrides
  };

  const encodedHeader = Buffer.from(JSON.stringify(header)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = encodedHeader + "." + encodedPayload;
  const signature = crypto.sign(
    "RSA-SHA256",
    Buffer.from(signingInput),
    testKeys.privateKey
  ).toString("base64url");

  return signingInput + "." + signature;
}

const customerToken = createTestToken("user-1");
const adminToken = createTestToken("admin-1", "ADMIN");

// Auth 2.4 OAuth client_credentials token: no user_id or role.
const paymentToken = createTestToken("payments-service", undefined, {
  user_id: undefined,
  role: undefined,
  client_id: "payments-service",
  scope: "orders:pay"
});

const paymentTokenWithoutScope = createTestToken("payments-service", undefined, {
  user_id: undefined,
  role: undefined,
  client_id: "payments-service",
  scope: "profile"
});

const paymentTokenWrongClient = createTestToken("payments-service", undefined, {
  user_id: undefined,
  role: undefined,
  client_id: "other-service",
  scope: "orders:pay"
});

let mockServer;
let appServer;
let db;
let baseUrl;
let tempDir;

let inventoryStatus = 200;
let reserveCalls = 0;
let releaseCalls = 0;
const shipmentStatuses = new Map();

const validOrder = {
  customer: {
    name: "Test Customer",
    address: "Test Address",
    city: "Casablanca"
  },
  items: [{ productId: 1, quantity: 2 }]
};

function insertOrder(id, status = "PENDING_PAYMENT") {
  db.prepare(`
    INSERT INTO orders (
      id, user_id, customer_name, customer_address,
      customer_city, total, status, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, "user-1", "Test Customer", "Test Address",
    "Casablanca", 100, status, new Date().toISOString()
  );

  db.prepare(`
    INSERT INTO order_items (
      order_id, product_id, name, price, quantity
    )
    VALUES (?, ?, ?, ?, ?)
  `).run(id, 1, "Test Product", 50, 2);
}

// Send requests with CUSTOMER or ADMIN token
async function send(method, route, body, token = customerToken) {
  return fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

test.before(async () => {
  // Create an isolated temporary database.
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "orders-test-"));
  const dbPath = path.join(tempDir, "orders-test.db");

  const schemaPath = path.join(
    __dirname,
    "..",
    "..",
    "msoa_sqlite_databases",
    "orders",
    "schema.sql"
  );

  db = new Database(dbPath);
  db.exec(fs.readFileSync(schemaPath, "utf8"));
  db.close();

  process.env.ORDERS_DB_PATH = dbPath;
  process.env.JWT_PUBLIC_KEY = testKeys.publicKey;

  // Mock external services.
  mockServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");

    // Catalog service (API v2: price = { amount, currency })
    if (req.method === "GET" && req.url === "/v2/products/1?currency=MAD") {
     return res.end(JSON.stringify({
       id: 1,
       name: "Test Product",
       price: { amount: 50, currency: "MAD" }
     }));
    }

    // Inventory service
    if (req.url === "/api/inventory/reserve") {
      reserveCalls++;
      res.statusCode = inventoryStatus;
      return res.end(JSON.stringify(
        inventoryStatus === 409
          ? { message: "Insufficient stock." }
          : { message: "Stock reserved." }
      ));
    }

    if (req.url === "/api/inventory/release") {
      releaseCalls++;
      return res.end(JSON.stringify({
        message: "Stock released."
      }));
    }

    // Shipping service
    if (
      req.method === "GET" &&
      req.url.startsWith("/api/shipments/order/")
    ) {
      const orderId = decodeURIComponent(
        req.url.split("/").pop()
      );

      // Verify that Orders forwards the authorization token.
      if (req.headers.authorization !== `Bearer ${customerToken}`) {
        res.statusCode = 401;
        return res.end(JSON.stringify({
          message: "Missing authorization token."
        }));
      }

      const status = shipmentStatuses.get(orderId);

      if (!status) {
        res.statusCode = 404;
        return res.end(JSON.stringify({
          message: "Shipment not found."
        }));
      }

      return res.end(JSON.stringify({ status }));
    }

    res.statusCode = 404;
    res.end(JSON.stringify({
      message: "Mock route not found."
    }));
  });

  await new Promise(resolve =>
    mockServer.listen(0, "127.0.0.1", resolve)
  );

  const mockUrl = `http://127.0.0.1:${mockServer.address().port}`;

  process.env.AUTH_URL = mockUrl;
  process.env.CATALOG_URL = mockUrl;
  process.env.INVENTORY_URL = mockUrl;
  process.env.SHIPPING_URL = mockUrl;

  // Load Orders after setting environment variables.
  const app = require("../server");
  db = require("../database");

  // Existing test data
  insertOrder("order-1");

  insertOrder("order-2");
  db.prepare(`
    UPDATE orders SET user_id = ? WHERE id = ?
  `).run("user-2", "order-2");

  appServer = http.createServer(app);

  await new Promise(resolve =>
    appServer.listen(0, "127.0.0.1", resolve)
  );

  baseUrl = `http://127.0.0.1:${appServer.address().port}`;
});

test.after(async () => {
  if (appServer) {
    await new Promise(resolve => appServer.close(resolve));
  }

  if (db && db.open) {
    db.close();
  }

  if (mockServer) {
    await new Promise(resolve => mockServer.close(resolve));
  }

  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  delete process.env.ORDERS_DB_PATH;
  delete process.env.JWT_PUBLIC_KEY;
  delete process.env.AUTH_URL;
  delete process.env.CATALOG_URL;
  delete process.env.INVENTORY_URL;
  delete process.env.SHIPPING_URL;
});

// ------------------------------------
// GET tests (3)
// ------------------------------------

test("GET /api/orders rejects requests without a token", async () => {
  const response = await fetch(`${baseUrl}/api/orders`);

  assert.equal(response.status, 401);
});

test("GET /api/orders rejects invalid tokens", async () => {
  const response = await fetch(`${baseUrl}/api/orders`, {
    headers: {
      Authorization: "Bearer invalid-token"
    }
  });

  assert.equal(response.status, 401);
});


test("JWT rejects a token signed with an untrusted key", async () => {
  const attacker = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: "msoa-auth", aud: "msoa-api", sub: "user-1",
    user_id: "user-1", role: "CUSTOMER", token_type: "access",
    iat: now, exp: now + 1800
  })).toString("base64url");
  const input = header + "." + payload;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(input), attacker.privateKey).toString("base64url");
  const response = await send("GET", "/api/orders", undefined, input + "." + signature);
  assert.equal(response.status, 401);
});

test("JWT rejects expired tokens", async () => {
  const token = createTestToken("user-1", "CUSTOMER", {
    exp: Math.floor(Date.now() / 1000) - 120
  });
  const response = await send("GET", "/api/orders", undefined, token);
  assert.equal(response.status, 401);
});

test("JWT rejects an incorrect issuer", async () => {
  const token = createTestToken("user-1", "CUSTOMER", { iss: "wrong-issuer" });
  const response = await send("GET", "/api/orders", undefined, token);
  assert.equal(response.status, 401);
});

test("JWT rejects an incorrect audience", async () => {
  const token = createTestToken("user-1", "CUSTOMER", { aud: "wrong-audience" });
  const response = await send("GET", "/api/orders", undefined, token);
  assert.equal(response.status, 401);
});

test("JWT rejects a non-access token", async () => {
  const token = createTestToken("user-1", "CUSTOMER", { token_type: "refresh" });
  const response = await send("GET", "/api/orders", undefined, token);
  assert.equal(response.status, 401);
});

test("JWT rejects HS256 algorithm", async () => {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: "msoa-auth", aud: "msoa-api", sub: "user-1",
    user_id: "user-1", role: "CUSTOMER", token_type: "access",
    iat: now, exp: now + 1800
  })).toString("base64url");
  const input = header + "." + payload;
  const signature = crypto.createHmac("sha256", "test-secret").update(input).digest("base64url");
  const response = await send("GET", "/api/orders", undefined, input + "." + signature);
  assert.equal(response.status, 401);
});

test("GET /api/orders returns only the authenticated user's orders", async () => {
  const response = await send("GET", "/api/orders");

  assert.equal(response.status, 200);

  const orders = await response.json();

  assert.equal(orders.length, 1);
  assert.equal(orders[0].id, "order-1");
  assert.equal(orders[0].userId, "user-1");
});

// ------------------------------------
// ADMIN authorization tests (3)
// ------------------------------------

test("ADMIN can see all users' orders", async () => {
  const response = await send(
    "GET",
    "/api/orders",
    undefined,
    adminToken
  );

  assert.equal(response.status, 200);

  const orders = await response.json();
  const orderIds = orders.map(order => order.id);

  assert.ok(orderIds.includes("order-1"));
  assert.ok(orderIds.includes("order-2"));
});

test("ADMIN can access another user's order details", async () => {
  const response = await send(
    "GET",
    "/api/orders/order-2",
    undefined,
    adminToken
  );

  assert.equal(response.status, 200);

  const order = await response.json();

  assert.equal(order.id, "order-2");
  assert.equal(order.userId, "user-2");
});

test("CUSTOMER cannot access another user's order details", async () => {
  const response = await send(
    "GET",
    "/api/orders/order-2"
  );

  assert.equal(response.status, 403);
});

// ------------------------------------
// POST tests (3)
// ------------------------------------

test("POST /api/orders creates an order successfully", async () => {
  inventoryStatus = 200;

  const response = await send(
    "POST",
    "/api/orders",
    validOrder
  );

  assert.equal(response.status, 201);

  const order = await response.json();

  // Verify the OrderCreated event was stored in the transactional outbox.
  const outboxEvent = db.prepare(
    "SELECT * FROM outbox_events WHERE aggregate_id = ?"
  ).get(order.id);

  assert.ok(outboxEvent, "OrderCreated event must exist in outbox");
  assert.equal(outboxEvent.event_type, "OrderCreated");
  assert.equal(outboxEvent.topic, "orders.events");
  assert.equal(outboxEvent.message_key, order.id);
  assert.equal(outboxEvent.status, "PENDING");
  assert.equal(outboxEvent.attempts, 0);

  const event = JSON.parse(outboxEvent.payload);

  assert.equal(event.eventId, outboxEvent.event_id);
  assert.equal(event.eventType, "OrderCreated");
  assert.equal(event.version, 1);
  assert.equal(event.source, "orders");
  assert.equal(event.data.orderId, order.id);
  assert.equal(event.data.userId, "user-1");
  assert.equal(event.data.total, 100);
  assert.equal(event.data.currency, "MAD");
  assert.deepEqual(event.data.items, [
    { productId: 1, quantity: 2, price: 50 }
  ]);

  assert.equal(order.status, "PENDING_PAYMENT");
  assert.equal(order.total, 100);
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].quantity, 2);
  assert.equal(order.items[0].price, 50);
});

test("POST /api/orders rejects an invalid body", async () => {
  const response = await send(
    "POST",
    "/api/orders",
    {
      customer: {},
      items: []
    }
  );

  assert.equal(response.status, 400);
});

test("POST /api/orders returns 409 when stock is insufficient", async () => {
  inventoryStatus = 409;

  const response = await send(
    "POST",
    "/api/orders",
    validOrder
  );

  assert.equal(response.status, 409);

  inventoryStatus = 200;
});

test("Compensation releases reserved stock when order database insert fails", async () => {
  inventoryStatus = 200;

  const previousReserveCalls = reserveCalls;
  const previousReleaseCalls = releaseCalls;

  // Force the orders INSERT to fail after stock reservation.
  db.exec(`
    CREATE TRIGGER force_order_insert_failure
    BEFORE INSERT ON orders
    WHEN NEW.customer_name = 'Compensation Failure'
    BEGIN
      SELECT RAISE(ABORT, 'Forced database failure for compensation test');
    END;
  `);

  try {
    const compensationOrder = {
      ...validOrder,
      customer: {
        ...validOrder.customer,
        name: "Compensation Failure"
      }
    };

    const response = await send(
      "POST",
      "/api/orders",
      compensationOrder
    );

    assert.equal(response.status, 500);

    // Inventory reservation must have happened.
    assert.equal(reserveCalls, previousReserveCalls + 1);

    // Compensation must release the previously reserved stock.
    assert.equal(releaseCalls, previousReleaseCalls + 1);

    // The failed order must not be persisted.
    const savedOrder = db.prepare(`
      SELECT * FROM orders
      WHERE customer_name = ?
    `).get("Compensation Failure");

    assert.equal(savedOrder, undefined);

    console.log("COMPENSATION VERIFIED: reserve succeeded, DB insert failed, stock released, no order persisted.");
  } finally {
    db.exec("DROP TRIGGER IF EXISTS force_order_insert_failure");
    inventoryStatus = 200;
  }
});

// ------------------------------------
// PATCH tests (2)
// ------------------------------------

test("Auth 2.4 payments-service can mark a pending order as PAID", async () => {
  insertOrder("patch-payments-service");

  const response = await send(
    "PATCH",
    "/api/orders/patch-payments-service/status",
    { status: "PAID" },
    paymentToken
  );

  assert.equal(response.status, 200);
  const order = await response.json();
  assert.equal(order.status, "PAID");
});

test("JWT rejects payments-service token without orders:pay scope", async () => {
  const response = await send(
    "PATCH",
    "/api/orders/patch-no-scope/status",
    { status: "PAID" },
    paymentTokenWithoutScope
  );

  assert.equal(response.status, 401);
});

test("JWT rejects payments-service token with a mismatched client_id", async () => {
  const response = await send(
    "PATCH",
    "/api/orders/patch-wrong-client/status",
    { status: "PAID" },
    paymentTokenWrongClient
  );

  assert.equal(response.status, 401);
});

test("payments-service cannot move an order from PAID to SHIPPED", async () => {
  insertOrder("patch-payments-shipped", "PAID");

  const response = await send(
    "PATCH",
    "/api/orders/patch-payments-shipped/status",
    { status: "SHIPPED" },
    paymentToken
  );

  assert.equal(response.status, 403);
});

test("payments-service token cannot access customer order listing", async () => {
  const response = await send(
    "GET",
    "/api/orders",
    undefined,
    paymentToken
  );

  assert.equal(response.status, 403);
});

test("PATCH allows CUSTOMER to mark their own PENDING_PAYMENT order as PAID", async () => {
  const response = await send(
    "PATCH",
    "/api/orders/order-1/status",
    { status: "PAID" },
    customerToken
  );

  assert.equal(response.status, 200);

  const order = await response.json();
  assert.equal(order.status, "PAID");
});

test("PATCH rejects CUSTOMER when updating another user's order", async () => {
  insertOrder("patch-other-owner");
  db.prepare("UPDATE orders SET user_id = ? WHERE id = ?")
    .run("user-2", "patch-other-owner");

  const response = await send(
    "PATCH",
    "/api/orders/patch-other-owner/status",
    { status: "PAID" },
    customerToken
  );

  assert.equal(response.status, 403);
});

test("PATCH rejects CUSTOMER transitions other than PENDING_PAYMENT to PAID", async () => {
  insertOrder("patch-customer-invalid");

  const response = await send(
    "PATCH",
    "/api/orders/patch-customer-invalid/status",
    { status: "SHIPPED" },
    customerToken
  );

  assert.equal(response.status, 403);
});

test("PATCH /api/orders/:id/status allows ADMIN valid transitions", async () => {
  insertOrder("patch-admin-valid");

  const response = await send(
    "PATCH",
    "/api/orders/patch-admin-valid/status",
    { status: "PAID" },
    adminToken
  );

  assert.equal(response.status, 200);

  const order = await response.json();
  assert.equal(order.status, "PAID");
});

test("PATCH /api/orders/:id/status rejects an invalid transition", async () => {
  insertOrder("patch-invalid");

  const response = await send(
    "PATCH",
    "/api/orders/patch-invalid/status",
    { status: "DELIVERED" },
    adminToken
  );

  assert.equal(response.status, 400);
});

// ------------------------------------
// Cancellation tests (3)
// ------------------------------------

test("Cancel order in PENDING_PAYMENT status and store OrderCancelled event", async () => {
  insertOrder("cancel-pending");

  const previousReleaseCalls = releaseCalls;

  const response = await send(
    "POST",
    "/api/orders/cancel-pending/cancel"
  );

  assert.equal(releaseCalls, previousReleaseCalls,
    "Cancellation must not release stock directly.");

  assert.equal(response.status, 200);

  const order = await response.json();
  assert.equal(order.status, "CANCELLED");

  const outboxEvent = db.prepare(`
    SELECT * FROM outbox_events
    WHERE aggregate_id = ? AND event_type = ?
  `).get("cancel-pending", "OrderCancelled");

  assert.ok(outboxEvent, "OrderCancelled event must exist");
  assert.equal(outboxEvent.topic, "orders.events");
  assert.equal(outboxEvent.message_key, "cancel-pending");
  assert.equal(outboxEvent.status, "PENDING");

  const event = JSON.parse(outboxEvent.payload);
  assert.equal(event.eventId, outboxEvent.event_id);
  assert.equal(event.eventType, "OrderCancelled");
  assert.equal(event.version, 1);
  assert.equal(event.source, "orders");
  assert.equal(event.data.orderId, "cancel-pending");
  assert.equal(event.data.userId, "user-1");
  assert.ok(event.occurredAt);
});

test("Cancel order in PAID status and store OrderCancelled event", async () => {
  insertOrder("cancel-paid", "PAID");

  const previousReleaseCalls = releaseCalls;

  const response = await send(
    "POST",
    "/api/orders/cancel-paid/cancel"
  );

  assert.equal(releaseCalls, previousReleaseCalls,
    "Cancellation must not release stock directly.");

  assert.equal(response.status, 200);

  const order = await response.json();
  assert.equal(order.status, "CANCELLED");

  const outboxEvent = db.prepare(`
    SELECT * FROM outbox_events
    WHERE aggregate_id = ? AND event_type = ?
  `).get("cancel-paid", "OrderCancelled");

  assert.ok(outboxEvent, "OrderCancelled event must exist");
  assert.equal(outboxEvent.topic, "orders.events");
  assert.equal(outboxEvent.message_key, "cancel-paid");

  const event = JSON.parse(outboxEvent.payload);
  assert.equal(event.eventId, outboxEvent.event_id);
  assert.equal(event.eventType, "OrderCancelled");
  assert.equal(event.version, 1);
  assert.equal(event.source, "orders");
  assert.equal(event.data.orderId, "cancel-paid");
  assert.equal(event.data.userId, "user-1");
  assert.ok(event.occurredAt);
});

test("Cancel order returns 409 and stores no event when shipment is already shipped", async () => {
  insertOrder("cancel-shipped", "PAID");

  shipmentStatuses.set("cancel-shipped", "SHIPPED");

  const response = await send(
    "POST",
    "/api/orders/cancel-shipped/cancel"
  );

  assert.equal(response.status, 409);

  const order = db.prepare(`
    SELECT status FROM orders WHERE id = ?
  `).get("cancel-shipped");

  assert.equal(order.status, "PAID");

  const outboxEvent = db.prepare(`
    SELECT * FROM outbox_events
    WHERE aggregate_id = ? AND event_type = ?
  `).get("cancel-shipped", "OrderCancelled");

  assert.equal(outboxEvent, undefined);
});
