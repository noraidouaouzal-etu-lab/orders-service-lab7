const db = require("./database");

const isPostgres = db.isPostgres === true;

function convertPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

async function all(sql, params = []) {
  if (isPostgres) {
    const result = await db.query(convertPlaceholders(sql), params);
    return result.rows;
  }

  return db.prepare(sql).all(...params);
}

async function get(sql, params = []) {
  if (isPostgres) {
    const result = await db.query(convertPlaceholders(sql), params);
    return result.rows[0];
  }

  return db.prepare(sql).get(...params);
}

async function run(sql, params = []) {
  if (isPostgres) {
    const result = await db.query(convertPlaceholders(sql), params);

    return {
      changes: result.rowCount,
      rows: result.rows
    };
  }

  return db.prepare(sql).run(...params);
}

function createSqliteTransaction() {
  return {
    all: (sql, params = []) => db.prepare(sql).all(...params),
    get: (sql, params = []) => db.prepare(sql).get(...params),
    run: (sql, params = []) => db.prepare(sql).run(...params)
  };
}

async function transaction(sqliteWork, postgresWork) {
  if (!isPostgres) {
    const tx = createSqliteTransaction();

    return db.transaction(() => sqliteWork(tx))();
  }

  const client = await db.connect();

  try {
    await client.query("BEGIN");

    const tx = {
      all: (sql, params = []) => allWithClient(client, sql, params),
      get: (sql, params = []) => getWithClient(client, sql, params),
      run: (sql, params = []) => runWithClient(client, sql, params)
    };

    const result = await postgresWork(tx);

    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function allWithClient(client, sql, params = []) {
  const result = await client.query(convertPlaceholders(sql), params);
  return result.rows;
}

async function getWithClient(client, sql, params = []) {
  const result = await client.query(convertPlaceholders(sql), params);
  return result.rows[0];
}

async function runWithClient(client, sql, params = []) {
  const result = await client.query(convertPlaceholders(sql), params);

  return {
    changes: result.rowCount,
    rows: result.rows
  };
}

module.exports = {
  isPostgres,
  all,
  get,
  run,
  transaction
};
