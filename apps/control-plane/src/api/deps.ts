import type { Principal, TeamId, TeamRpc } from "../contracts.ts";
import type { Directory } from "../directory/directory.ts";

/** Same shape as `UiContext` in src/ui/index.ts. */
export interface UiContextInput {
  readonly principal: Principal | null;
  readonly userName?: string;
  readonly recentlyVerified: boolean;
}

export type TeamClient = Pick<
  TeamRpc,
  | "onPush"
  | "onPullRequest"
  | "status"
  | "listRevisions"
  | "approve"
  | "reject"
  | "listServers"
  | "replan"
  | "listLinks"
>;

/** What the router needs from the Worker environment. src/http.ts wires the real bindings. */
export interface RouterDeps {
  readonly publicUrl: string;
  readonly directory: Directory;
  readonly team: (teamId: TeamId) => TeamClient;
  readonly ui: (request: Request, context: UiContextInput) => Promise<Response>;
  readonly agent: (request: Request) => Promise<Response>;
  readonly waitUntil: (promise: Promise<unknown>) => void;
}
