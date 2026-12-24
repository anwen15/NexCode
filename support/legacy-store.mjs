import { handoffSchema } from '../dist/backend/src/handoff.js'

// Isolated fixtures only. Restore the previous one-transfer-per-role constraint.
export function toV16(db) {
  db.exec('DROP TABLE turn_accounts; ALTER TABLE turns DROP COLUMN requested_model')
  db.exec('DROP TABLE delegation_artifacts; DROP TABLE delegations; PRAGMA user_version=16;')
}

export function toV15(db) {
  toV16(db)
  db.exec(`ALTER TABLE handoffs RENAME TO v16_handoffs;
    ${handoffSchema.slice(handoffSchema.indexOf('CREATE TABLE handoffs'))}
    INSERT INTO handoffs SELECT id,run_id,task_id,role,source,original,source_identity,source_scope,target,cause,state,
      CASE WHEN role='coordinator' THEN 2 ELSE 1 END,plan_version,progress_version,sequence,claim_digest,created_at FROM v16_handoffs;
    DROP TABLE v16_handoffs; DROP TABLE role_corrections; DROP TABLE role_dispatches;
    DROP TABLE task_roles; DROP TABLE role_authority;
    PRAGMA user_version=15;`)
}

// Recreate the old schema in synthetic, isolated migration fixtures only.
export function toV14(db) {
  toV15(db)
  db.exec(`INSERT OR IGNORE INTO legacy_reports SELECT dispatch_id,version,request_id,payload_digest,output FROM reports;
    INSERT OR IGNORE INTO legacy_dispatch_inputs SELECT run_id,task_id,dispatch_id,needs_id,source_dispatch_id,report_version
      FROM dispatch_inputs;
    DROP VIEW dispatch_inputs; DROP VIEW reports;
    DROP TABLE reviews; DROP TABLE artifact_inputs; DROP TABLE acceptance; DROP TABLE artifacts;
    ALTER TABLE dispatches DROP COLUMN task_version;
    ALTER TABLE legacy_reports RENAME TO reports;
    ALTER TABLE legacy_dispatch_inputs RENAME TO dispatch_inputs;
    PRAGMA user_version=14;`)
}
