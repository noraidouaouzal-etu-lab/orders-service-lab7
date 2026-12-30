
const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const db = require("./dbAdapter");

const app = express();
const PORT = process.env.PORT || 8084;

const AUTH_URL = process.env.AUTH_URL || "http://127.0.0.1:8081";
const CATALOG_URL = process.env.CATALOG_URL || "http://127.0.0.1:8082";
// Catalog API v2 returns price = { amount, currency }; v1 returned a plain number.
// Orders reads both shapes (tolerant reader) and always asks Catalog for MAD.
function readCatalogPrice(product) {
  const raw = product?.price;
  return Number(raw !== null && typeof raw === "object" ? raw.amount : raw);
}
const INVENTORY_URL = process.env.INVENTORY_URL || "http://127.0.0.1:8083";
const { reserveStockGrpc, releaseStockGrpc } = require("./inventoryGrpc");
const INVENTORY_TRANSPORT = (process.env.INVENTORY_TRANSPORT || "grpc").toLowerCase();
const SHIPPING_URL = process.env.SHIPPING_URL || "http://127.0.0.1:8086";

app.use(cors());
app.use(express.json());

// ---------- Authentication ----------

function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      message: "Authentication token is required.",
      error: "Authentication token is required."
    });
  }

  try {
    const token = authHeader.slice(7);
    const parts = token.split(".");

    if (parts.length !== 3 || parts.some(part => !part)) {
      throw new Error("Malformed JWT.");
    }

    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    const header = JSON.parse(
      Buffer.from(encodedHeader, "base64url").toString("utf8")
    );
    const payload = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8")
    );

    if (header.alg !== "RS256") {
      throw new Error("Unsupported JWT algorithm.");
    }

    let publicKey = process.env.JWT_PUBLIC_KEY;
    const fs = require("node:fs");
    const path = require("node:path");
    const publicKeyFile =
      process.env.JWT_PUBLIC_KEY_FILE || path.join(__dirname, "jwt-public.pem");

    if (!publicKey && fs.existsSync(publicKeyFile)) {
      publicKey = fs.readFileSync(publicKeyFile, "utf8");
    }

    if (!publicKey) {
      console.error("JWT public key is not configured.");
      return res.status(503).json({
        message: "Authentication is not configured.",
        error: "JWT public key is not configured."
      });
    }

    const signingInput = Buffer.from(
      encodedHeader + "." + encodedPayload
    );

    const signature = Buffer.from(encodedSignature, "base64url");

    const signatureValid = crypto.verify(
      "RSA-SHA256",
      signingInput,
      publicKey,
      signature
    );

    if (!signatureValid) {
      throw new Error("Invalid JWT signature.");
    }

    const now = Math.floor(Date.now() / 1000);
    const tolerance = 30;

    if (
      payload.iss !== "msoa-auth" ||
      payload.aud !== "msoa-api" ||
      typeof payload.sub !== "string" ||
      !payload.sub ||
      !Number.isFinite(payload.iat) ||
      !Number.isFinite(payload.exp) ||
      payload.iat > now + tolerance ||
      payload.exp <= now - tolerance ||
      payload.exp <= payload.iat ||
      payload.token_type !== "access"
    ) {
      throw new Error("JWT claims are invalid or expired.");
    }

    // Auth 2.4 service-to-service principal.
    if (
      payload.sub === "payments-service" ||
      payload.client_id === "payments-service"
    ) {
      const scopes = Array.isArray(payload.scope)
        ? payload.scope
        : typeof payload.scope === "string"
          ? payload.scope.split(/\s+/).filter(Boolean)
          : [];

      if (
        payload.sub !== "payments-service" ||
        payload.client_id !== "payments-service" ||
        !scopes.includes("orders:pay")
      ) {
        throw new Error("Invalid payments-service identity or scope.");
      }

      req.user = {
        id: payload.sub,
        client_id: payload.client_id,
        scope: scopes,
        type: "service"
      };

      return next();
    }

    // Existing CUSTOMER / ADMIN user-token contract.
    if (
      payload.user_id !== payload.sub ||
      !["CUSTOMER", "ADMIN"].includes(payload.role)
    ) {
      throw new Error("User JWT claims are invalid.");
    }

    req.user = {
      id: payload.sub,
      user_id: payload.user_id,
      role: payload.role,
      type: "user"
    };

    return next();
  } catch (error) {
    return res.status(401).json({
      message: "Invalid or expired token.",
      error: "Invalid or expired token."
    });
  }
}

// Service principals must not use customer-facing order endpoints.
function requireUserPrincipal(req, res, next) {
  if (req.user?.type !== "user") {
    return res.status(403).json({
      message: "A user token is required for this operation."
    });
  }

  return next();
}

// ---------- Helpers ----------

async function apiCall(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();

  let data = null;

  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!response.ok) {
    const error = new Error(
      data?.detail ||
      data?.message ||
      `External service error: ${response.status}`
    );

    error.status = response.status;
    throw error;
  }

  return data;
}

async function mapOrder(order) {
  const items = await db.all(`
    SELECT
      product_id AS productId,
      name,
      price,
      quantity
    FROM order_items
    WHERE order_id = ?
  `, [order.id]);

  return {
    id: order.id,
    userId: order.user_id,
    customer: {
      name: order.customer_name,
      address: order.customer_address,
      city: order.customer_city
    },
    total: order.total,
    status: order.status,
    createdAt: order.created_at,
    items
  };
}

async function getOrderItems(orderId) {
  return db.all(`
    SELECT
      product_id AS productId,
      quantity
    FROM order_items
    WHERE order_id = ?
  `, [orderId]);
}

async function reserveStock(items) {
  if (INVENTORY_TRANSPORT === "grpc") {
    return reserveStockGrpc(items);
  }
  return apiCall(`${INVENTORY_URL}/api/inventory/reserve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      items: items.map(item => ({
        productId: String(item.productId),
        quantity: item.quantity
      }))
    })
  });
}

async function releaseStock(items) {
  if (INVENTORY_TRANSPORT === "grpc") {
    return releaseStockGrpc(items);
  }
  return apiCall(`${INVENTORY_URL}/api/inventory/release`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      items: items.map(item => ({
        productId: String(item.productId),
        quantity: item.quantity
      }))
    })
  });
}

// ---------- Health check ----------

app.get("/", (req, res) => {
  res.json({
    message: "Orders Microservice is running!"
  });
});

// ---------- GET all orders ----------

app.get("/api/orders", authenticate, requireUserPrincipal, async (req, res) => {
  try {
    let orders;

    if (req.user.role === "ADMIN") {
      orders = await db.all(`
        SELECT *
        FROM orders
        ORDER BY created_at DESC
      `);
    } else {
      orders = await db.all(`
        SELECT *
        FROM orders
        WHERE user_id = ?
        ORDER BY created_at DESC
      `, [req.user.id]);
    }

    const result = await Promise.all(orders.map(mapOrder));
    res.json(result);

  } catch (error) {
    console.error("Error fetching orders:", error);

    res.status(500).json({
      message: "Failed to fetch orders."
    });
  }
});

// ---------- GET order by ID ----------

app.get("/api/orders/:id", authenticate, requireUserPrincipal, async (req, res) => {
  try {
    const order = await db.get(`
      SELECT *
      FROM orders
      WHERE id = ?
    `, [req.params.id]);

    if (!order) {
      return res.status(404).json({
        message: "Order not found."
      });
    }

    if (
      req.user.role !== "ADMIN" &&
      String(order.user_id) !== String(req.user.id)
    ) {
      return res.status(403).json({
        message: "You are not allowed to access this order."
      });
    }

    res.json(await mapOrder(order));

  } catch (error) {
    console.error("Error fetching order:", error);

    res.status(500).json({
      message: "Failed to fetch order."
    });
  }
});

// ---------- POST create order ----------

app.post("/api/orders", authenticate, requireUserPrincipal, async (req, res) => {
  let stockReserved = false;
  let normalizedItems = [];

  try {
    const { customer, items } = req.body;
    const userId = req.user.id;

    if (
      !customer?.name ||
      !customer?.address ||
      !customer?.city
    ) {
      return res.status(400).json({
        message: "Customer name, address and city are required."
      });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        message: "Order must contain at least one item."
      });
    }

    // Validate and combine duplicate product IDs.
    const quantities = new Map();

    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);

      if (
        !Number.isInteger(productId) ||
        productId <= 0 ||
        !Number.isInteger(quantity) ||
        quantity <= 0
      ) {
        return res.status(400).json({
          message: "Invalid productId or quantity."
        });
      }

      quantities.set(
        productId,
        (quantities.get(productId) || 0) + quantity
      );
    }

    // Get authoritative product information from Catalog.
    for (const [productId, quantity] of quantities) {
      const product = await apiCall(
        `${CATALOG_URL}/v2/products/${productId}?currency=MAD`
      );

      if (
        !product ||
        product.id == null ||
        !Number.isFinite(readCatalogPrice(product)) ||
        readCatalogPrice(product) < 0
      ) {
        return res.status(502).json({
          message: `Invalid product information for product ${productId}.`
        });
      }

      normalizedItems.push({
        productId,
        name: product.name,
        price: readCatalogPrice(product),
        quantity
      });
    }

    const total = normalizedItems.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0
    );

    // Reserve stock before saving the order.
    await reserveStock(normalizedItems);
    stockReserved = true;

    const orderId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const eventId = crypto.randomUUID();

    // Save order, items and outbox event in one database transaction.
    const event = {
      eventId,
      eventType: "OrderCreated",
      version: 1,
      occurredAt: createdAt,
      source: "orders",
      data: {
        orderId,
        userId: String(userId),
        total,
        currency: "MAD",
        items: normalizedItems.map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
          price: item.price
        }))
      }
    };

    const insertOrderSql = `
      INSERT INTO orders (
        id,
        user_id,
        customer_name,
        customer_address,
        customer_city,
        total,
        status,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const insertItemsSql = `
      INSERT INTO order_items (
        order_id,
        product_id,
        name,
        price,
        quantity
      )
      VALUES (?, ?, ?, ?, ?)
    `;

    const insertEventSql = `
      INSERT INTO outbox_events (
        event_id, event_type, aggregate_id,
        topic, message_key, payload, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `;

    await db.transaction(
      (tx) => {
        tx.run(insertOrderSql, [
          orderId,
          userId,
          customer.name,
          customer.address,
          customer.city,
          total,
          "PENDING_PAYMENT",
          createdAt
        ]);

        for (const item of normalizedItems) {
          tx.run(insertItemsSql, [
            orderId,
            item.productId,
            item.name,
            item.price,
            item.quantity
          ]);
        }

        tx.run(insertEventSql, [
          eventId,
          "OrderCreated",
          orderId,
          "orders.events",
          orderId,
          JSON.stringify(event),
          createdAt
        ]);
      },
      async (tx) => {
        await tx.run(insertOrderSql, [
          orderId,
          userId,
          customer.name,
          customer.address,
          customer.city,
          total,
          "PENDING_PAYMENT",
          createdAt
        ]);

        for (const item of normalizedItems) {
          await tx.run(insertItemsSql, [
            orderId,
            item.productId,
            item.name,
            item.price,
            item.quantity
          ]);
        }

        await tx.run(insertEventSql, [
          eventId,
          "OrderCreated",
          orderId,
          "orders.events",
          orderId,
          JSON.stringify(event),
          createdAt
        ]);
      }
    );

    stockReserved = false;

    const savedOrder = await db.get(`
      SELECT *
      FROM orders
      WHERE id = ?
    `, [orderId]);

    return res.status(201).json(await mapOrder(savedOrder));

  } catch (error) {
    console.error("Error creating order:", error);

    // Release stock if saving the order failed.
    if (stockReserved) {
      try {
        await releaseStock(normalizedItems);
      } catch (releaseError) {
        console.error(
          "CRITICAL: Could not release reserved stock:",
          releaseError
        );
      }
    }

    res.status(error.status || error.statusCode || 500).json({
      message: error.message || "Failed to create order."
    });
  }
});

// ---------- PATCH order status ----------

app.patch("/api/orders/:id/status", authenticate, async (req, res) => {
  try {
    const { status } = req.body;
    const orderId = req.params.id;

    const order = await db.get(`
      SELECT *
      FROM orders
      WHERE id = ?
    `, [orderId]);

    if (!order) {
      return res.status(404).json({
        message: "Order not found."
      });
    }

    if (req.user.type === "service") {
      // payments-service is restricted to the payment transition only.
      if (
        req.user.client_id !== "payments-service" ||
        !req.user.scope.includes("orders:pay") ||
        order.status !== "PENDING_PAYMENT" ||
        status !== "PAID"
      ) {
        return res.status(403).json({
          message: "payments-service can only pay pending orders with orders:pay scope."
        });
      }
    } else if (req.user.role !== "ADMIN") {
      // Temporary compatibility: CUSTOMER can still pay their own order
      // until the Payments service is validated end-to-end with Auth 2.4.
      if (String(order.user_id) !== String(req.user.id)) {
        return res.status(403).json({
          message: "You can only update your own orders."
        });
      }

      if (order.status !== "PENDING_PAYMENT" || status !== "PAID") {
        return res.status(403).json({
          message: "Customers can only mark their own pending orders as PAID."
        });
      }
    }

    const transitions = {
      PENDING_PAYMENT: ["PAID"],
      PAID: ["SHIPPED"],
      SHIPPED: ["DELIVERED"],
      DELIVERED: [],
      CANCELLED: []
    };

    if (!transitions[order.status]?.includes(status)) {
      return res.status(400).json({
        message: `Invalid status transition: ${order.status} -> ${status}`
      });
    }

    await db.run(`
      UPDATE orders
      SET status = ?
      WHERE id = ?
    `, [status, orderId]);

    const updatedOrder = await db.get(`
      SELECT *
      FROM orders
      WHERE id = ?
    `, [orderId]);

    res.json(await mapOrder(updatedOrder));

  } catch (error) {
    console.error("Error updating order status:", error);

    res.status(500).json({
      message: "Failed to update order status."
    });
  }
});

// ---------- POST cancel order ----------

app.post("/api/orders/:id/cancel", authenticate, requireUserPrincipal, async (req, res) => {
  let originalStatus = null;

  try {
    const orderId = req.params.id;

    const order = await db.get(`
      SELECT *
      FROM orders
      WHERE id = ?
    `, [orderId]);

    if (!order) {
      return res.status(404).json({
        message: "Order not found."
      });
    }

    if (String(order.user_id) !== String(req.user.id)) {
      return res.status(403).json({
        message: "You are not allowed to cancel this order."
      });
    }

    if (!["PENDING_PAYMENT", "PAID"].includes(order.status)) {
      return res.status(400).json({
        message: "This order cannot be cancelled."
      });
    }

    // Check whether the order has already been shipped.
    let shipment = null;

    try {
      shipment = await apiCall(
        `${SHIPPING_URL}/api/shipments/order/${encodeURIComponent(orderId)}`,
        {
          method: "GET",
          headers: {
            Authorization: req.headers.authorization
          }
        }
      );
    } catch (error) {
      if (error.status !== 404) {
        throw error;
      }
    }

    if (
      shipment &&
      !["PREPARING", "CANCELLED"].includes(shipment.status)
    ) {
      return res.status(409).json({
        message: "Cannot cancel an order that has already been shipped."
      });
    }
    originalStatus = order.status;

    // Update order status and save OrderCancelled event atomically.
    const occurredAt = new Date().toISOString();
    const eventId = crypto.randomUUID();

    const event = {
      eventId,
      eventType: "OrderCancelled",
      version: 1,
      occurredAt,
      source: "orders",
      data: {
        orderId,
        userId: String(order.user_id)
      }
    };

    const updateOrderSql = `
      UPDATE orders
      SET status = 'CANCELLED'
      WHERE id = ? AND status = ?
    `;

    const insertEventSql = `
      INSERT INTO outbox_events (
        event_id, event_type, aggregate_id,
        topic, message_key, payload, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `;

    const selectOrderSql = `
      SELECT *
      FROM orders
      WHERE id = ?
    `;

    const cancelledOrder = await db.transaction(
      (tx) => {
        const result = tx.run(updateOrderSql, [
          orderId,
          originalStatus
        ]);

        if (result.changes !== 1) {
          throw new Error(
            "Order status changed; cancellation was not completed."
          );
        }

        tx.run(insertEventSql, [
          eventId,
          "OrderCancelled",
          orderId,
          "orders.events",
          orderId,
          JSON.stringify(event),
          occurredAt
        ]);

        return tx.get(selectOrderSql, [orderId]);
      },
      async (tx) => {
        const result = await tx.run(updateOrderSql, [
          orderId,
          originalStatus
        ]);

        if (result.changes !== 1) {
          throw new Error(
            "Order status changed; cancellation was not completed."
          );
        }

        await tx.run(insertEventSql, [
          eventId,
          "OrderCancelled",
          orderId,
          "orders.events",
          orderId,
          JSON.stringify(event),
          occurredAt
        ]);

        return tx.get(selectOrderSql, [orderId]);
      }
    );

    res.json(await mapOrder(cancelledOrder));

  } catch (error) {
    console.error("Error cancelling order:", error);

    res.status(error.status || 500).json({
      message: error.message || "Failed to cancel order."
    });
  }
});

// ---------- Start server ----------

if (require.main === module) {
  const outboxPublisher = require("./outboxPublisher");

  const server = app.listen(PORT, () => {
    console.log(`Orders Service running on port ${PORT}`);
    outboxPublisher.start();
  });

  let shuttingDown = false;

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(`[Orders] ${signal} received. Shutting down...`);

    server.close(async () => {
      await outboxPublisher.stop();
      console.log("[Orders] HTTP server closed.");
      process.exit(0);
    });
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

module.exports = app;
