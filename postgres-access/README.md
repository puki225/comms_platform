# postgres-access (comms DB, read-only)

Read-only HTTPS proxy in front of the **comms platform** Postgres (tables `comms_conversations`, `comms_messages`, `comms_stage_log`, `comms_thread_aliases`). Lets an assistant inspect tickets over plain HTTPS. It cannot change data.

- Every route except `/health` needs header `x-api-key: <API_KEY>`. The service refuses to start without `API_KEY`.
- Every query runs inside `BEGIN READ ONLY … ROLLBACK`, so Postgres itself rejects writes and DDL. One statement per request. Results capped at 500 rows, 8 s timeout.

## Endpoints
- `GET /health`
- `GET /tables`
- `GET /schema/:table`
- `POST /query` `{ "sql": "SELECT ..." }`

## Variables
- `DATABASE_URL`: comms Postgres connection string (use Railway's *private* URL if the service is in the same project).
- `API_KEY`: long random secret (`openssl rand -hex 32`).
- `PORT`: default 8080. `PGSSL=off` if the connection is over Railway's private network without TLS.

## Recommended: a read-only database user
Belt and braces, run once in the comms DB and use this user in `DATABASE_URL`:
```sql
CREATE ROLE comms_reader LOGIN PASSWORD 'choose-a-long-password';
GRANT CONNECT ON DATABASE railway TO comms_reader;
GRANT USAGE ON SCHEMA public TO comms_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO comms_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO comms_reader;
```

## Deploy (Railway)
New Railway service from the `comms_platform` repo, **Settings → Root Directory = `postgres-access`**, set the variables above, deploy (`npm start`). Then query it like the finance proxy, e.g. `curl -H "x-api-key: $KEY" -H 'content-type: application/json' -d '{"sql":"select status, count(*) from comms_conversations group by 1"}' https://<service>.up.railway.app/query`.
