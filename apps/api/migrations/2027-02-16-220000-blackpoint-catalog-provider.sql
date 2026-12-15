-- Admit Blackpoint Cyber as an EDR provider in the existing software catalog
-- provider check. Admission does not add installer support; that remains
-- controlled by EDR provider capabilities.
-- No new table or column. This migration writes no rows.
ALTER TABLE software_catalog
  DROP CONSTRAINT IF EXISTS software_catalog_integration_provider_chk;
ALTER TABLE software_catalog
  ADD CONSTRAINT software_catalog_integration_provider_chk
  CHECK (integration_provider IS NULL OR integration_provider IN ('huntress', 'sentinelone', 'bitdefender', 'emsisoft', 'blackpoint'));
