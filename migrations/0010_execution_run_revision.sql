-- Révision d'artefact déclarée par le run auteur (SHA Git 40 hex, sha256 64 hex ou sha256:<64 hex>).
ALTER TABLE execution_runs ADD COLUMN revision TEXT;
ALTER TABLE execution_runs
  ADD CONSTRAINT execution_runs_revision_format CHECK (
    revision IS NULL
    OR revision ~ '^(?:[0-9a-f]{40}|(?:sha256:)?[0-9a-f]{64})$'
  );
