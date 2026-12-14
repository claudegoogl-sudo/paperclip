export {};

import type { AgentApiKeyScope, BoardApiKeyScope, ClientScopes } from "@paperclipai/shared";

declare global {
  namespace Express {
    interface Request {
      actor: {
        type: "board" | "agent" | "none";
        userId?: string;
        userName?: string | null;
        userEmail?: string | null;
        agentId?: string;
        companyId?: string;
        companyIds?: string[];
        sessionId?: string | null;
        memberships?: Array<{
          companyId: string;
          membershipRole?: string | null;
          status?: string;
        }>;
        onBehalfOfMemberships?: Array<{
          companyId: string;
          membershipRole?: string | null;
          status?: string;
        }>;
        isInstanceAdmin?: boolean;
        ignoreInstanceAdmin?: boolean;
        canManageExperimentalSettings?: boolean;
        keyId?: string;
        keyScope?: AgentApiKeyScope;
        keyCompanyId?: string | null;
        keyLockedProfile?: string | null;
        keyScopes?: ClientScopes | null;
        // Board-key scope. Only meaningful when source === "board_key".
        // Null/absent = unscoped (key inherits user authority); kind:plugin_ops
        // restricts the key to plugin ops + issue read/comment. Enforced by
        // enforceBoardKeyScopeMiddleware in server/src/middleware/auth.ts.
        boardKeyScope?: BoardApiKeyScope;
        // Expiry of the board API key currently authenticating this request.
        // Only meaningful when source === "board_key". Used to enforce the
        // privilege ceiling on POST /api/board-api-keys: a
        // board key cannot mint a successor that outlives itself.
        boardKeyExpiresAt?: Date | null;
        runId?: string;
        onBehalfOfUserId?: string | null;
        authorizingUserId?: string;
        identityContextId?: string | null;
        source?: "local_implicit" | "session" | "board_key" | "agent_key" | "agent_jwt" | "mcp_oauth" | "cloud_tenant" | "cloud_control" | "none";
      };
    }
  }
}
