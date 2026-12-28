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

-- Count the business run once, even with no models or several providers.
-- Keep unpriced facts so that changing rates never requires a backfill.
CREATE FUNCTION seikotrace.facts(doc jsonb)
RETURNS TABLE(provider text, model text, kind text, outcome text, dropped bigint,
              input_tokens bigint, output_tokens bigint, cached bigint, reported boolean)
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT '', '', 'run', doc #>> '{run,status}', coalesce((doc #>> '{run,dropped}')::bigint, 0),
           0::bigint, 0::bigint, 0::bigint, false
    UNION ALL
    SELECT s->>'provider', s->>'model',
           CASE WHEN u IS NULL THEN 'missing'
                WHEN NOT u ? 'cached' AND (u->>'input')::bigint > 0 THEN 'unsplit'
                ELSE 'known' END, '', 0,
           coalesce((u->>'input')::bigint,0), coalesce((u->>'output')::bigint,0),
           coalesce((u->>'cached')::bigint,0), coalesce(u ? 'cached',false)
    FROM jsonb_array_elements(doc #> '{run,spans}') s
    CROSS JOIN LATERAL (SELECT s->'usage' AS u) usage_row
    WHERE s->>'kind' = 'model'
$$;

CREATE TABLE seikotrace.rollups (
    tenant text, app text, environment text, operation text,
    slot bigint, provider text, model text, kind text,
    n bigint NOT NULL, ok bigint NOT NULL, errors bigint NOT NULL, canceled bigint NOT NULL,
    dropped bigint NOT NULL, input_tokens bigint NOT NULL, output_tokens bigint NOT NULL,
    cached bigint NOT NULL, reports bigint NOT NULL,
    PRIMARY KEY (tenant, app, environment, operation, slot, provider, model, kind)
);

-- NEW TABLE contains only newly inserted rows. Group before the upsert so a
-- busy batch takes one lock per counter, in a consistent order across writers.
CREATE FUNCTION seikotrace.accumulate() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    INSERT INTO seikotrace.rollups AS old_totals
    SELECT tenant, app, environment, operation, started_ms / 300000 * 300000,
           f.provider, f.model, f.kind,
           count(*), count(*) FILTER (WHERE outcome='ok'), count(*) FILTER (WHERE outcome='error'),
           count(*) FILTER (WHERE outcome='canceled'), sum(dropped),
           sum(input_tokens), sum(output_tokens), sum(cached), count(*) FILTER (WHERE reported)
    FROM new_runs CROSS JOIN LATERAL seikotrace.facts(record) f
    GROUP BY 1,2,3,4,5,6,7,8 ORDER BY 1,2,3,4,5,6,7,8
    ON CONFLICT (tenant, app, environment, operation, slot, provider, model, kind)
    DO UPDATE SET
        n = old_totals.n + excluded.n,
        ok = old_totals.ok + excluded.ok,
        errors = old_totals.errors + excluded.errors,
        canceled = old_totals.canceled + excluded.canceled,
        dropped = old_totals.dropped + excluded.dropped,
        input_tokens = old_totals.input_tokens + excluded.input_tokens,
        output_tokens = old_totals.output_tokens + excluded.output_tokens,
        cached = old_totals.cached + excluded.cached,
        reports = old_totals.reports + excluded.reports;
    RETURN NULL;
END
$$;

CREATE TRIGGER maintain_rollups AFTER INSERT ON seikotrace.runs
REFERENCING NEW TABLE AS new_runs FOR EACH STATEMENT EXECUTE FUNCTION seikotrace.accumulate();
