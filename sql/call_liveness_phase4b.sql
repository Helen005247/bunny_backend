-- Future opt-in Star calls only. Run BEFORE deploying backend/frontend.
-- No historical call is backfilled, closed or deleted by this migration.
-- Existing production Phase4B scanner/guard (including historical exclusions)
-- are NOT replaced. The backend calls the scoped recovery RPC before scanning.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.call_sessions
    ADD COLUMN IF NOT EXISTS liveness_last_seen_at timestamptz,
    ADD COLUMN IF NOT EXISTS liveness_recovered_at timestamptz;

-- Single-row, owner-scoped operation. UPDATE locks/rechecks ended_at and the
-- managed marker; a late heartbeat cannot resurrect an ended call.
CREATE OR REPLACE FUNCTION public.hermit_call_liveness(
    p_user_id uuid, p_call_id bigint, p_action text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
    v_now timestamptz := clock_timestamp();
    v_call public.call_sessions%ROWTYPE;
BEGIN
    IF p_user_id IS NULL OR p_call_id IS NULL OR p_call_id <= 0 OR
       p_action IS NULL OR p_action NOT IN ('heartbeat','release') THEN
        RAISE EXCEPTION 'INVALID_CALL_LIVENESS_INPUT';
    END IF;
    SELECT * INTO v_call FROM public.call_sessions
    WHERE id=p_call_id AND user_id=p_user_id AND agent_key='xingxing'
    FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
    IF v_call.ended_at IS NOT NULL THEN RETURN jsonb_build_object('status','ended'); END IF;
    IF v_call.liveness_last_seen_at IS NULL THEN RETURN jsonb_build_object('status','unmanaged'); END IF;
    IF p_action='release' THEN
        UPDATE public.call_sessions SET ended_at=greatest(started_at,v_now)
        WHERE id=v_call.id AND user_id=p_user_id AND agent_key='xingxing' AND ended_at IS NULL;
        RETURN jsonb_build_object('status','ended');
    END IF;
    UPDATE public.call_sessions SET liveness_last_seen_at=greatest(liveness_last_seen_at,v_now)
    WHERE id=v_call.id AND user_id=p_user_id AND agent_key='xingxing' AND ended_at IS NULL;
    RETURN jsonb_build_object('status','active');
END;
$$;

-- Before a Phase4B scan: expire only negotiated new calls with ten minutes
-- without any authenticated activity. Row-lock recheck protects concurrent
-- heartbeats and normal hangups; no event/Thought/summary is created here.
-- ended_at is an estimated last confirmed activity, NOT the scan time.
CREATE OR REPLACE FUNCTION public.hermit_reap_stale_calls(p_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
    v_now timestamptz := clock_timestamp();
    v_count integer;
BEGIN
    IF p_user_id IS NULL THEN RAISE EXCEPTION 'INVALID_CALL_LIVENESS_INPUT'; END IF;
    UPDATE public.call_sessions
    SET ended_at=greatest(started_at,liveness_last_seen_at),
        liveness_recovered_at=v_now
    WHERE user_id=p_user_id AND agent_key='xingxing'
        AND ended_at IS NULL AND liveness_last_seen_at IS NOT NULL
        AND liveness_last_seen_at <= v_now - interval '10 minutes'
        AND started_at <= v_now - interval '10 minutes';
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN jsonb_build_object('status','ok','recovered',v_count);
END;
$$;
REVOKE ALL ON FUNCTION public.hermit_call_liveness(uuid,bigint,text) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.hermit_reap_stale_calls(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.hermit_call_liveness(uuid,bigint,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.hermit_reap_stale_calls(uuid) TO service_role;
COMMIT;
