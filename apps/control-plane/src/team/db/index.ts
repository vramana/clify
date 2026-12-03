/**
 * TeamDO storage, as modules organised by lifecycle. Each module owns its tables and its
 * transactions; nothing outside this folder writes SQL.
 *
 *   settings   kv, s3_storages
 *   templates  templates (refresh time in settings)
 *   links      links (removal cascades to the modules that keep rows per link)
 *   servers    servers
 *   revisions  revisions
 *   journal    ops, pending_applied, applied, generated, connections, domains
 *   backups    backups, backup_runs
 *   resources  resource_state
 *   variables  variables
 */
import { type Storage, migrate } from "../../lib/sql.ts";
import { type ApplyJournal, makeApplyJournal } from "./journal.ts";
import { type BackupStore, makeBackupStore } from "./backups.ts";
import { type Links, makeLinks } from "./links.ts";
import { type ResourceStates, makeResourceStates } from "./resources.ts";
import { type Revisions, makeRevisions } from "./revisions.ts";
import { MIGRATIONS } from "./schema.ts";
import { type ServerList, makeServerList } from "./servers.ts";
import { type Settings, makeSettings } from "./settings.ts";
import { type TemplateCache, makeTemplateCache } from "./templates.ts";
import { type VariableStore, makeVariableStore } from "./variables.ts";

export interface TeamDb {
  readonly settings: Settings;
  readonly templates: TemplateCache;
  readonly links: Links;
  readonly servers: ServerList;
  readonly revisions: Revisions;
  readonly journal: ApplyJournal;
  readonly backups: BackupStore;
  readonly resources: ResourceStates;
  readonly variables: VariableStore;
}

export interface Clock {
  readonly now: () => number;
  /** Ids of new revisions and ops. */
  readonly randomId: (prefix: string) => string;
}

/** Migrates the schema and returns the modules. Call from the DO constructor. */
export const openTeamDb = (storage: Storage, clock: Clock): TeamDb => {
  migrate(storage, MIGRATIONS);
  const settings = makeSettings(storage);
  const resources = makeResourceStates(storage);
  const revisions = makeRevisions(storage, clock);
  const backups = makeBackupStore(storage, resources, clock.now);
  const journal = makeApplyJournal(storage, { revisions, backups, states: resources, ...clock });
  const variables = makeVariableStore(storage);
  return {
    settings,
    templates: makeTemplateCache(storage, settings, clock.now),
    links: makeLinks(storage, [revisions, resources, variables, journal, backups]),
    servers: makeServerList(storage),
    revisions,
    journal,
    backups,
    resources,
    variables,
  };
};

export type { AppliedRecord, Connection, DomainRecord } from "./journal.ts";
export type { BackupSchedule } from "./backups.ts";
export type { RevisionEvent, RevisionRecord } from "./revisions.ts";
export { toRevisionSummary } from "./revisions.ts";
