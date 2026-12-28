-- Optional grants for a new, dedicated installation. Provision two separate
-- roles first. Replace the names with your own non-owner roles as appropriate.
-- Each role can access its granted tables across the database's tenant keys.
-- These privileges alone are NOT tenant isolation.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA seikotrace FROM PUBLIC;
GRANT USAGE ON SCHEMA seikotrace TO seikotrace_writer, seikotrace_viewer;
GRANT EXECUTE ON FUNCTION seikotrace.facts(jsonb) TO seikotrace_writer, seikotrace_viewer;

GRANT SELECT, INSERT ON seikotrace.runs TO seikotrace_writer;
GRANT INSERT ON seikotrace.requests TO seikotrace_writer;
GRANT SELECT, INSERT, UPDATE ON seikotrace.rollups TO seikotrace_writer;
GRANT EXECUTE ON FUNCTION seikotrace.ingest(text,jsonb) TO seikotrace_writer;

GRANT SELECT ON seikotrace.runs, seikotrace.rollups TO seikotrace_viewer;
GRANT EXECUTE ON FUNCTION seikotrace.summary(text,text,text,text,bigint,bigint,bigint,jsonb)
    TO seikotrace_viewer;
