import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env.ts";

/**
 * Placeholder. Implements `DirectoryRpc` from ../contracts.ts.
 * Keep this class thin: wire storage and env into domain modules next to it.
 */
export class DirectoryDO extends DurableObject<Env> {}
