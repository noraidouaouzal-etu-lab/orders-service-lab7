# Orders Microservice — MSOA TP7, TP8 & TP9

Individual repository for the Orders microservice.

## Structure

- `msoa-backend/orders-service`: Orders API, database adapter, Kafka outbox, Inventory gRPC client, tests and migrations.
- `msoa-backend/contracts`: Inventory gRPC contract.
- `msoa-backend/msoa_sqlite_databases/orders`: SQLite schema and seed.
- `k8s/orders`: Kubernetes Deployment, Service, NGINX and HPA manifests.

## Requirements

- Node.js 22
- npm
- Docker
- Kubernetes cluster and kubectl

## Local execution

From the repository root:

```bash
cd msoa-backend/orders-service
npm ci
npm test
npm run init-db
npm start

```

Default API port: `8084`.

## Docker image

Published image: `noraidouaouzal/orders-service:2.4`

Docker Hub: https://hub.docker.com/r/noraidouaouzal/orders-service

## Kubernetes deployment

Run these commands from the repository root:

```bash
kubectl apply -f k8s/orders/service.yaml
kubectl apply -f k8s/orders/deployment.yaml
kubectl apply -f k8s/orders/hpa.yaml
```

## HPA configuration

- Minimum replicas: 1
- Maximum replicas: 6
- CPU utilization target: 70%
- CPU request: 200m
- CPU limit: 500m
- Memory request: 128Mi
- Memory limit: 256Mi

## Security limitation ? payment status

**Auth 2.4 service-to-service authorization:** Orders locally verifies RS256 access tokens using the Auth public key. The `payments-service` principal must have `sub=payments-service`, `client_id=payments-service`, and the `orders:pay` scope. This service token is authorized only for the `PENDING_PAYMENT` -> `PAID` transition. It cannot access customer-facing order endpoints or perform other status transitions.

**Public key configuration:** Kubernetes mounts the `jwt-public.pem` key from the `jwt-public-key` ConfigMap at `/keys/public/jwt-public.pem`. Orders reads it through `JWT_PUBLIC_KEY_FILE`.

**Temporary compatibility limitation:** Until Payments has been validated end-to-end with the Auth 2.4 service token, a CUSTOMER can still mark their own order as `PAID` from `PENDING_PAYMENT`. This compatibility path is intentionally retained to avoid breaking the existing payment flow. It must be removed only after successful end-to-end validation with Payments.

Changing an order status to `PAID` is not, by itself, proof that payment was actually received or confirmed by a payment provider.
