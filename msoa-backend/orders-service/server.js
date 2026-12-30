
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

async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      message: "Authentication token is required.",
      error: "Authentication token is required."
    });
  }

  try {
    const response = await fetch(`${AUTH_URL}/api/auth/me`, {
      method: "GET",
      headers: {
        Authorization: authHeader
      }
    });

    const user = await response.json();

    if (!response.ok || !user.id) {
      return res.status(401).json({
        message: user.message || "Invalid or expired token.",
        error: user.error || "Invalid or expired token."
      });
    }

    req.user = user;
    next();

  } catch (error) {
    console.error("Auth service error:", error.message);

    return res.status(503).json({
      message: "Authentication service unavailable.",
      error: "Authentication service unavailable."
    });
  }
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

app.get("/api/orders", authenticate, async (req, res) => {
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

app.get("/api/orders/:id", authenticate, async (req, res) => {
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

app.post("/api/orders", authenticate, async (req, res) => {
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

    if (String(order.user_id) !== String(req.user.id)) {
      return res.status(403).json({
        message: "You are not allowed to update this order."
      });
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

app.post("/api/orders/:id/cancel", authenticate, async (req, res) => {
  let stockReleased = false;
  let items = [];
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

    items = await getOrderItems(orderId);
    originalStatus = order.status;

    // Release reserved stock.
    await releaseStock(items);
    stockReleased = true;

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

    stockReleased = false;

    res.json(await mapOrder(cancelledOrder));

  } catch (error) {
    console.error("Error cancelling order:", error);

    // Restore stock if cancellation failed after releasing it.
    if (stockReleased) {
      try {
        await reserveStock(items);
      } catch (reserveError) {
        console.error(
          "CRITICAL: Could not restore stock after failed cancellation:",
          reserveError
        );
      }
    }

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
