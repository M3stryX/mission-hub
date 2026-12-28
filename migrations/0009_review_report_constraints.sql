-- Un seul review_report par run relu (clé = reviewedRunId, pas le hash).
CREATE UNIQUE INDEX review_report_reviewed_run_key
  ON review_report (reviewed_run_id);

-- Le rapport ne peut pas être vide : il doit porter un verdict et un périmètre.
ALTER TABLE review_report
  ADD CONSTRAINT review_report_scope_present CHECK (
    metadata_json ? 'scope'
    AND metadata_json ? 'budget'
    AND metadata_json ? 'attemptId'
  );
