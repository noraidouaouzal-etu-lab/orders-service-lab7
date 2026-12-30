const { Kafka, logLevel } = require("kafkajs");
const db = require("./dbAdapter");

const brokers = (process.env.KAFKA_BROKERS || "localhost:9092")
  .split(",")
  .map((broker) => broker.trim())
  .filter(Boolean);

const kafka = new Kafka({
  clientId: "orders-outbox-publisher",
  brokers,
  logLevel: logLevel.ERROR,
  retry: {
    initialRetryTime: 300,
    retries: 5
  }
});

const producer = kafka.producer({
  allowAutoTopicCreation: false
});

const BATCH_SIZE = 20;
const POLL_INTERVAL_MS = 2000;
const RECONNECT_INTERVAL_MS = 5000;

let running = false;
let connected = false;
let loopPromise = null;
let publishing = false;

const GET_PENDING_EVENTS_SQL = `
  SELECT event_id, event_type, topic, message_key, payload
  FROM outbox_events
  WHERE status = 'PENDING'
  ORDER BY created_at ASC
  LIMIT ?
`;

const MARK_PUBLISHED_SQL = `
  UPDATE outbox_events
  SET status = 'PUBLISHED',
      published_at = ?,
      last_error = NULL
  WHERE event_id = ?
    AND status = 'PENDING'
`;

const MARK_FAILED_SQL = `
  UPDATE outbox_events
  SET attempts = attempts + 1,
      last_error = ?
  WHERE event_id = ?
    AND status = 'PENDING'
`;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function publishPendingEvents() {
  if (!running || !connected || publishing) return;

  publishing = true;

  try {
    const events = await db.all(GET_PENDING_EVENTS_SQL, [BATCH_SIZE]);

    for (const event of events) {
      if (!running || !connected) break;

      try {
        await producer.send({
          topic: event.topic,
          acks: -1,
          messages: [
            {
              key: event.message_key,
              value: event.payload
            }
          ]
        });

        await db.run(MARK_PUBLISHED_SQL, [new Date().toISOString(), event.event_id]);

        console.log(
          `[Outbox] Published ${event.event_type}: ${event.event_id}`
        );
      } catch (error) {
        await db.run(MARK_FAILED_SQL, [
          String(error.message || error).slice(0, 1000),
          event.event_id
        ]);

        console.error(
          `[Outbox] Publish failed for ${event.event_id}:`,
          error.message
        );

        connected = false;
        break;
      }
    }
  } catch (error) {
    console.error("[Outbox] Polling error:", error.message);
  } finally {
    publishing = false;
  }
}

async function runLoop() {
  while (running) {
    if (!connected) {
      try {
        await producer.connect();
        connected = true;

        console.log(
          "[Outbox] Kafka producer connected:",
          brokers.join(", ")
        );
      } catch (error) {
        console.error(
          "[Outbox] Kafka unavailable. Retrying in 5 seconds:",
          error.message
        );

        try {
          await producer.disconnect();
        } catch (_) {
          // Ignore disconnect errors after a failed connection.
        }

        if (running) await wait(RECONNECT_INTERVAL_MS);
        continue;
      }
    }

    await publishPendingEvents();

    if (!connected) {
      try {
        await producer.disconnect();
      } catch (error) {
        console.error("[Outbox] Disconnect error:", error.message);
      }

      if (running) await wait(RECONNECT_INTERVAL_MS);
      continue;
    }

    if (running) await wait(POLL_INTERVAL_MS);
  }
}

async function start() {
  if (running) return;

  running = true;
  loopPromise = runLoop().catch((error) => {
    console.error("[Outbox] Publisher loop error:", error.message);
    running = false;
  });
}

async function stop() {
  running = false;

  if (loopPromise) {
    await loopPromise;
    loopPromise = null;
  }

  while (publishing) {
    await wait(50);
  }

  if (connected) {
    try {
      await producer.disconnect();
    } catch (error) {
      console.error("[Outbox] Disconnect error:", error.message);
    }
  }

  connected = false;
  console.log("[Outbox] Publisher stopped.");
}

module.exports = {
  start,
  stop,
  publishPendingEvents
};
