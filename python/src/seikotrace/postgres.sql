-- SeikoTrace PostgreSQL schema v1. Install once, as a transaction, in an
-- application-owned database. Only trusted, SDK-validated v1 records belong here.
-- Never grant direct mutation of history or derived data to dashboard users.
CREATE SCHEMA seikotrace;

CREATE TABLE seikotrace.runs (
    tenant text NOT NULL CHECK (length(tenant) BETWEEN 1 AND 64),
    trace_id text GENERATED ALWAYS AS (record #>> '{run,traceId}') STORED,
    app text GENERATED ALWAYS AS (record #>> '{run,app}') STORED NOT NULL,
    environment text GENERATED ALWAYS AS (record #>> '{run,environment}') STORED NOT NULL,
    operation text GENERATED ALWAYS AS (record #>> '{run,name}') STORED NOT NULL,
    started_ms bigint GENERATED ALWAYS AS ((record #>> '{run,startedAt}')::bigint) STORED NOT NULL,
    record jsonb NOT NULL,
    PRIMARY KEY (tenant, trace_id),
    CHECK (trace_id ~ '^[0-9a-f]{32}$' AND started_ms BETWEEN 0 AND 9007199254740991),
    CHECK ((record @> '{"version":1,"run":{"version":1},"flow":{"version":1}}'
        AND jsonb_typeof(record #> '{run,spans}') = 'array'
        AND record #>> '{run,status}' IN ('ok','error','canceled','unknown')) IS TRUE)
);
CREATE INDEX runs_scope_time ON seikotrace.runs
    (tenant, app, environment, operation, started_ms, trace_id);

-- One model request can only be attributed once within a tenant.
CREATE TABLE seikotrace.requests (
    tenant text NOT NULL,
    request_id uuid NOT NULL,
    trace_id text NOT NULL,
    PRIMARY KEY (tenant, request_id),
    FOREIGN KEY (tenant, trace_id) REFERENCES seikotrace.runs
);

CREATE FUNCTION seikotrace.ingest(p_tenant text, batch jsonb) RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    inserted integer;
BEGIN
    IF jsonb_typeof(batch) IS DISTINCT FROM 'array' OR jsonb_array_length(batch) NOT BETWEEN 1 AND 256 THEN
        RAISE EXCEPTION 'Expected 1..256 validated records';
    END IF;
    WITH added AS (
        INSERT INTO seikotrace.runs(tenant, record)
        SELECT p_tenant, r FROM jsonb_array_elements(batch) r
        ORDER BY r #>> '{run,traceId}'
        ON CONFLICT (tenant, trace_id) DO NOTHING
        RETURNING tenant, trace_id, record
    ), linked AS (
        INSERT INTO seikotrace.requests(tenant, request_id, trace_id)
        SELECT tenant, (s->>'requestId')::uuid, trace_id
        FROM added CROSS JOIN LATERAL jsonb_array_elements(record #> '{run,spans}') s
        WHERE s ? 'requestId'
        ORDER BY 2
    )
    SELECT count(*) INTO inserted FROM added;
    -- A separate statement sees concurrent committed inserts under READ COMMITTED.
    -- Check every input, including conflicting duplicates within a single batch.
    IF inserted <> jsonb_array_length(batch) AND EXISTS (
        SELECT FROM jsonb_array_elements(batch) r
        LEFT JOIN seikotrace.runs t
          ON t.tenant = p_tenant AND t.trace_id = r #>> '{run,traceId}'
        WHERE t.record IS DISTINCT FROM r
    ) THEN
        RAISE EXCEPTION 'Conflicting SeikoTrace run';
    END IF;
    RETURN inserted;
END
$$;
