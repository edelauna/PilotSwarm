/** Private one-way marker unions. URL ciphertext expiry remains owned by 0106. */
export function urlResultRedactionMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.url_result_redactions (
    session_id TEXT NOT NULL, operation_id TEXT NOT NULL, server_key TEXT NOT NULL,
    revision BIGINT NOT NULL DEFAULT 1, closed BOOLEAN NOT NULL DEFAULT FALSE,
    manifest JSONB, updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (session_id, operation_id, server_key),
    CHECK ((closed AND manifest IS NULL) OR (NOT closed AND manifest IS NOT NULL))
);
CREATE OR REPLACE FUNCTION ${s}.cms_url_redaction_append(p_binding JSONB, p_manifest JSONB, p_initial BOOLEAN) RETURNS JSONB AS $$
DECLARE current_row ${s}.url_result_redactions%ROWTYPE; merged JSONB; marker_count INTEGER; length_count INTEGER;
BEGIN
    IF p_manifest IS NULL OR jsonb_typeof(p_manifest) IS DISTINCT FROM 'object' OR octet_length(p_manifest::TEXT) > 32768
        OR p_manifest->>'version' IS DISTINCT FROM '1'
        OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_manifest) k) IS DISTINCT FROM ARRAY['bindingDigest','keyId','markers','version','withholdAll']::TEXT[]
        OR (p_manifest->>'keyId' ~ '^[A-Za-z0-9_.-]{1,64}$') IS DISTINCT FROM TRUE
        OR (p_manifest->>'bindingDigest' ~ '^[a-f0-9]{64}$') IS DISTINCT FROM TRUE
        OR jsonb_typeof(p_manifest->'withholdAll') IS DISTINCT FROM 'boolean'
        OR jsonb_typeof(p_manifest->'markers') IS DISTINCT FROM 'array'
        OR jsonb_array_length(p_manifest->'markers') > 128 THEN RAISE EXCEPTION 'REDACTION_INVALID'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_manifest->'markers') m WHERE
        jsonb_typeof(m->'bytes') IS DISTINCT FROM 'number' OR (m->>'bytes')::INTEGER NOT BETWEEN 1 AND 4096 OR (m->>'digest' ~ '^[a-f0-9]{64}$') IS DISTINCT FROM TRUE
        OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(m) k) IS DISTINCT FROM ARRAY['bytes','digest']::TEXT[]) THEN RAISE EXCEPTION 'REDACTION_INVALID'; END IF;
    IF (SELECT count(DISTINCT m->>'bytes') FROM jsonb_array_elements(p_manifest->'markers') m) > 32 THEN RAISE EXCEPTION 'REDACTION_INVALID'; END IF;
    -- Session lock precedes operation lock, matching the deletion trigger's order.
    PERFORM 1 FROM ${s}.sessions WHERE session_id=p_binding->>'sessionId' AND deleted_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'REDACTION_SESSION_CLOSED'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('url-secret:' || (p_binding->>'sessionId') || ':' || (p_binding->>'operationId'), 0));
    SELECT * INTO current_row FROM ${s}.url_result_redactions WHERE session_id=p_binding->>'sessionId'
        AND operation_id=p_binding->>'operationId' AND server_key=p_binding->>'serverKey' FOR UPDATE;
    IF FOUND THEN
        IF current_row.closed THEN RAISE EXCEPTION 'REDACTION_CLOSED'; END IF;
        IF current_row.manifest->>'keyId' <> p_manifest->>'keyId' THEN RETURN to_jsonb(current_row); END IF;
        IF (current_row.manifest->>'withholdAll')::BOOLEAN OR (p_manifest->>'withholdAll')::BOOLEAN THEN
            merged := jsonb_set(current_row.manifest, '{withholdAll}', 'true');
            merged := jsonb_set(merged, '{markers}', '[]');
        ELSE
            IF current_row.manifest->>'bindingDigest' <> p_manifest->>'bindingDigest' THEN RAISE EXCEPTION 'REDACTION_CONFLICT'; END IF;
            SELECT COALESCE(jsonb_agg(m ORDER BY (m->>'bytes')::INTEGER,m->>'digest'), '[]'),count(*),count(DISTINCT m->>'bytes')
                INTO merged,marker_count,length_count FROM (
                    SELECT DISTINCT value AS m FROM jsonb_array_elements((current_row.manifest->'markers') || (p_manifest->'markers'))
                ) marker_union;
            IF marker_count > 128 OR length_count > 32 THEN
                merged := jsonb_set(jsonb_set(current_row.manifest, '{withholdAll}', 'true'), '{markers}', '[]');
            ELSE merged := jsonb_set(current_row.manifest, '{markers}', merged); END IF;
        END IF;
        UPDATE ${s}.url_result_redactions SET manifest=merged, revision=revision+1,updated_at=clock_timestamp()
            WHERE session_id=current_row.session_id AND operation_id=current_row.operation_id AND server_key=current_row.server_key
            RETURNING * INTO current_row;
    ELSE
        IF NOT p_initial THEN p_manifest := jsonb_set(jsonb_set(p_manifest, '{withholdAll}', 'true'), '{markers}', '[]'); END IF;
        INSERT INTO ${s}.url_result_redactions(session_id,operation_id,server_key,manifest)
            VALUES(p_binding->>'sessionId',p_binding->>'operationId',p_binding->>'serverKey',p_manifest) RETURNING * INTO current_row;
    END IF;
    RETURN to_jsonb(current_row);
END; $$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION ${s}.cms_url_redaction_get(p_binding JSONB) RETURNS JSONB AS $$
    SELECT to_jsonb(t) FROM ${s}.url_result_redactions t WHERE session_id=p_binding->>'sessionId'
        AND operation_id=p_binding->>'operationId' AND server_key=p_binding->>'serverKey';
$$ LANGUAGE sql;
CREATE OR REPLACE FUNCTION ${s}.cms_url_redaction_close(p_binding JSONB) RETURNS VOID AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('url-secret:' || (p_binding->>'sessionId') || ':' || (p_binding->>'operationId'), 0));
    INSERT INTO ${s}.url_result_redactions(session_id,operation_id,server_key,closed,manifest)
        VALUES(p_binding->>'sessionId',p_binding->>'operationId',p_binding->>'serverKey',TRUE,NULL)
    ON CONFLICT (session_id,operation_id,server_key) DO UPDATE SET closed=TRUE,manifest=NULL,
        revision=${s}.url_result_redactions.revision+1,updated_at=clock_timestamp();
END; $$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION ${s}.cms_url_redaction_keys() RETURNS JSONB AS $$
    SELECT COALESCE(jsonb_agg(key_id ORDER BY key_id),'[]') FROM (
        SELECT DISTINCT manifest->>'keyId' AS key_id FROM ${s}.url_result_redactions
        WHERE NOT closed AND NOT (manifest->>'withholdAll')::BOOLEAN
    ) keys_in_use;
$$ LANGUAGE sql;
CREATE OR REPLACE FUNCTION ${s}.cms_url_redaction_session_deleted() RETURNS TRIGGER AS $$
DECLARE affected RECORD;
BEGIN
    IF TG_OP = 'UPDATE' THEN IF NEW.deleted_at IS NULL THEN RETURN NEW; END IF; END IF;
    FOR affected IN SELECT operation_id,server_key FROM ${s}.url_result_redactions
        WHERE session_id=OLD.session_id AND NOT closed ORDER BY operation_id,server_key LOOP
        PERFORM ${s}.cms_url_redaction_close(jsonb_build_object('sessionId',OLD.session_id,'operationId',affected.operation_id,'serverKey',affected.server_key));
    END LOOP;
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END; $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS url_result_redaction_delete ON ${s}.sessions;
CREATE TRIGGER url_result_redaction_delete AFTER DELETE OR UPDATE OF deleted_at ON ${s}.sessions
    FOR EACH ROW EXECUTE FUNCTION ${s}.cms_url_redaction_session_deleted();
`;
}
