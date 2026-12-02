-- Cognition × Diary A1/A2 -- SAFE production read-only verification.
-- Replace the user UUID. No diary body/title or source data is returned.
SELECT j.status, count(*) AS jobs, max(j.updated_at) AS latest_updated_at
FROM public.cognition_diary_jobs j
WHERE j.user_id = '<YOUR_USER_UUID>'::uuid AND j.agent_id = 'star'
GROUP BY j.status ORDER BY j.status;

SELECT j.status, j.visibility AS chosen_visibility,
       d.visibility AS saved_visibility,
       (d.id IS NOT NULL) AS has_diary,
       (d.cognition_diary_job_id = j.id) AS real_source_link,
       j.created_at, j.updated_at
FROM public.cognition_diary_jobs j
LEFT JOIN public.agent_diary d
  ON d.cognition_diary_job_id=j.id AND d.user_id=j.user_id AND d.agent_id=j.agent_id
WHERE j.user_id='<YOUR_USER_UUID>'::uuid AND j.agent_id='star'
ORDER BY j.created_at DESC LIMIT 20;
