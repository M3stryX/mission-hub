-- Un seul review_report par run relu (clé = reviewedRunId, pas le hash).
CREATE UNIQUE INDEX IF NOT EXISTS summaries_review_report_one_per_run
  ON summaries ((metadata_json->>'reviewedRunId'))
  WHERE type = 'review_report'::summary_type;

CREATE INDEX IF NOT EXISTS summaries_review_report_recent_idx
  ON summaries (run_id, created_at DESC, id DESC)
  WHERE type = 'review_report'::summary_type;

-- Forme minimale d'un review_report (le reste est validé par le serveur, §8).
ALTER TABLE summaries
  ADD CONSTRAINT review_report_shape CHECK (
    type <> 'review_report'::summary_type
    OR (
      metadata_json ? 'schemaVersion'
      AND metadata_json ? 'missionId'
      AND metadata_json ? 'reviewedRunId'
      AND metadata_json ? 'verdict'
      AND metadata_json ? 'reviewedRevision'
      AND metadata_json ? 'session'
      AND metadata_json ? 'findings'
      AND metadata_json ? 'proofs'
      AND metadata_json ? 'scope'
      AND metadata_json ? 'budget'
      AND metadata_json ? 'attemptId'
    )
  );
