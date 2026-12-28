-- Contrat v3.5 : valeurs d'enum ajoutées en fin (append-only, jamais réutilisées).
DO $$
BEGIN
  ALTER TYPE summary_type ADD VALUE IF NOT EXISTS 'review_report';
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;
DO $$
BEGIN
  ALTER TYPE review_state ADD VALUE IF NOT EXISTS 'STALE';
EXCEPTION WHEN duplicate_object THEN NULL;
END
$$;
