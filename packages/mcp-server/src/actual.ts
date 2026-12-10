import * as api from '@actual-app/api';
import type { APIFileEntity } from '@actual-app/api/models';

/**
 * Connection settings for the MCP server. These mirror the well-known
 * `@actual-app/api` environment variables so the same configuration works
 * for every tool in the Actual ecosystem.
 */
export type ActualConnectionConfig = {
  /**
   * Local mode: directory containing budget files. Defaults to the
   * current working directory (same as `@actual-app/api`).
   */
  dataDir?: string;
  /**
   * Server mode: URL of a running Actual sync server. When set, server
   * mode is used and budget files are downloaded from the server.
   */
  serverURL?: string;
  /** Server mode: server password. */
  password?: string;
  /** Server mode: session token (alternative to a password). */
  sessionToken?: string;
  /**
   * Budget to open. In local mode this is the budget file id; in server
   * mode it is the budget's sync id. When omitted, the most recently
   * opened budget is loaded.
   */
  budgetSyncId?: string;
  /** Server mode: password of an encrypted server budget. */
  budgetPassword?: string;
  /**
   * Accept self-signed TLS certificates on the server connection
   * (self-hosted servers on the local network). Maps to
   * NODE_TLS_REJECT_UNAUTHORIZED=0 for this process.
   */
  tlsInsecure?: boolean;
};

export function getConnectionConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ActualConnectionConfig {
  return {
    dataDir: env.ACTUAL_DATA_DIR,
    serverURL: env.ACTUAL_SERVER_URL,
    password: env.ACTUAL_PASSWORD,
    sessionToken: env.ACTUAL_SESSION_TOKEN,
    budgetSyncId: env.ACTUAL_BUDGET_SYNC_ID,
    budgetPassword: env.ACTUAL_BUDGET_PASSWORD,
    tlsInsecure: env.ACTUAL_MCP_TLS_INSECURE === '1',
  };
}
export type ActualSession = {
  mode: 'local' | 'server';
  budgetId: string | null;
  budgetName: string | null;
};

/**
 * Owns the `@actual-app/api` lifecycle. `init` is async and somewhat
 * expensive (it boots loot-core and opens the budget database), so it is
 * only run once, lazily, on the first tool call.
 */
export class ActualClient {
  #config: ActualConnectionConfig;
  #session: ActualSession | null = null;
  #initPromise: Promise<ActualSession> | null = null;

  constructor(config: ActualConnectionConfig) {
    this.#config = config;
  }

  get session(): ActualSession | null {
    return this.#session;
  }

  get mode(): 'local' | 'server' {
    return this.#config.serverURL ? 'server' : 'local';
  }

  async connect(): Promise<ActualSession> {
    if (this.#session) {
      return this.#session;
    }

    if (!this.#initPromise) {
      this.#initPromise = this.#connect();
    }

    try {
      this.#session = await this.#initPromise;
      return this.#session;
    } catch (error) {
      // Allow a retry after a failed attempt (e.g. the server came online).
      this.#initPromise = null;
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    if (!this.#session) {
      return;
    }
    this.#session = null;
    this.#initPromise = null;
    await api.shutdown();
  }

  async #connect(): Promise<ActualSession> {
    const { dataDir, serverURL, password, sessionToken, budgetSyncId, budgetPassword } =
      this.#config;

    if (serverURL) {
      await api.init({
        serverURL,
        verbose: process.env.ACTUAL_MCP_VERBOSE === '1',
        ...(sessionToken
          ? { sessionToken }
          : { password: password ?? '' }),
      });
    } else {
      await api.init({
        verbose: process.env.ACTUAL_MCP_VERBOSE === '1',
        ...(dataDir ? { dataDir } : {}),
      });
    }

    let budgetId: string | null = null;
    let budgetName: string | null = null;

    const findLocalBudget = (syncId: string) =>
      api
        .getBudgets()
        .then(budgets =>
          budgets.find(
            file =>
              file.state !== 'remote' &&
              (file.groupId === syncId || file.cloudFileId === syncId),
          ),
        );

    if (budgetSyncId) {
      if (serverURL) {
        // Server files are downloaded by sync id before they can be opened.
        await api.downloadBudget(budgetSyncId, {
          password: budgetPassword,
        });
        const local = await findLocalBudget(budgetSyncId);
        budgetId = local?.id ?? budgetSyncId;
      } else {
        budgetId = budgetSyncId;
      }
      await api.loadBudget(budgetId);
    } else {
      const budgets = await api.getBudgets();
      if (budgets.length > 0) {
        const byLastOpened = (a: APIFileEntity, b: APIFileEntity) => {
          const aTime =
            (a as { lastOpened?: string }).lastOpened ?? '';
          const bTime =
            (b as { lastOpened?: string }).lastOpened ?? '';
          return bTime.localeCompare(aTime);
        };

        if (serverURL) {
          // Prefer a budget that is already downloaded to this server;
          // otherwise download the most recently opened remote file.
          const local = budgets.filter(file => file.state !== 'remote');
          const chosen =
            [...local].sort(byLastOpened)[0] ??
            [...budgets].sort(byLastOpened)[0];

          if (chosen.state === 'remote' && chosen.groupId) {
            await api.downloadBudget(chosen.groupId, {
              password: budgetPassword,
            });
            const downloaded = await findLocalBudget(chosen.groupId);
            budgetId = downloaded?.id ?? chosen.cloudFileId ?? null;
          } else {
            budgetId = chosen.id ?? chosen.cloudFileId ?? null;
          }
          budgetName = chosen.name ?? null;
        } else {
          const sorted = [...budgets].sort(byLastOpened);
          budgetId = sorted[0].id ?? null;
          budgetName = sorted[0].name ?? null;
        }

        if (budgetId) {
          await api.loadBudget(budgetId);
        }
      }
    }

    if (!budgetId) {
      throw new Error(
        `No budget found. ${serverURL ? 'Provide ACTUAL_BUDGET_SYNC_ID.' : 'Provide ACTUAL_DATA_DIR pointing at a directory with budget files, or ACTUAL_BUDGET_SYNC_ID.'}`,
      );
    }

    return {
      mode: serverURL ? 'server' : 'local',
      budgetId,
      budgetName,
    };
  }
}
