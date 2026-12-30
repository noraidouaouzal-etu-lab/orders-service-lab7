FROM noraidouaouzal/orders-service:2.0

WORKDIR /app

COPY orders-service/ ./orders-service/
COPY contracts/inventory.proto ./contracts/inventory.proto

COPY msoa_sqlite_databases/orders/schema.sql ./msoa_sqlite_databases/orders/schema.sql
COPY msoa_sqlite_databases/orders/seed.sql ./msoa_sqlite_databases/orders/seed.sql

WORKDIR /app/orders-service

RUN npm ci

EXPOSE 8084
CMD ["sh", "-c", "node kafka-proxy.js & npm run init-db && npm start"]
