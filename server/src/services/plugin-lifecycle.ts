/**
 * PluginLifecycleManager — state-machine controller for plugin status
 * transitions and worker process coordination.
 *
 * Each plugin moves through a well-defined state machine:
 *
 * ```
 *   installed ──→ ready ──→ disabled
 *       │            │         │
 *       │            ├──→ error│
 *       │            ↓         │
 *       │     upgrade_pending  │
 *       │            │         │
 *       ↓            ↓         ↓
 *              uninstalled
 * ```
 *
 * The lifecycle manager:
 *
 * 1. **Validates transitions** — Only transitions defined in
 *    `VALID_TRANSITIONS` are allowed; invalid transitions throw.
 *
 * 2. **Coordinates workers** — When a plugin moves to `ready`, its
 *    worker process is started. When it moves out of `ready`, the
 *    worker is stopped gracefully.
 *
 * 3. **Emits events** — `plugin.loaded`, `plugin.enabled`,
 *    `plugin.disabled`, `plugin.unloaded`, `plugin.status_changed`
 *    events are emitted so that other services (job coordinator,
 *    tool dispatcher, event bus) can react accordingly.
 *
 * 4. **Persists state** — Status changes are written to the database
 *    through the plugin registry service.
 *
 * @see PLUGIN_SPEC.md §12 — Process Model
 * @see PLUGIN_SPEC.md §12.5 — Graceful Shutdown Policy
 */
import { EventEmitter } from "node:events";
import type { Db } from "@paperclipai/db";
import type {
  PluginStatus,
  PluginRecord,
  PaperclipPluginManifestV1,
} from "@paperclipai/shared";
import { pluginRegistryService } from "./plugin-registry.js";
import { deliverStoredPluginConfig, pluginLoader, type PluginLoader } from "./plugin-loader.js";
import type { PluginEventBus } from "./plugin-event-bus.js";
import type { PluginWorkerManager, WorkerStartOptions } from "./plugin-worker-manager.js";
import { badRequest, notFound } from "../errors.js";
import { logger } from "../middleware/logger.js";

// ---------------------------------------------------------------------------
// Lifecycle state machine
// ---------------------------------------------------------------------------

/**
 * Valid state transitions for the plugin lifecycle.
 *
 *   installed → ready       (initial load succeeds)
 *   installed → error       (initial load fails)
 *   installed → uninstalled (abort installation)
 *
 *   ready → disabled        (operator disables plugin)
 *   ready → error           (runtime failure)
 *   ready → upgrade_pending (upgrade with new capabilities)
 *   ready → uninstalled     (uninstall)
 *
 *   disabled → ready        (operator re-enables plugin)
 *   disabled → uninstalled  (uninstall while disabled)
 *
 *   error → ready           (retry / recovery)
 *   error → uninstalled     (give up and uninstall)
 *
 *   upgrade_pending → ready       (operator approves new capabilities)
 *   upgrade_pending → error       (upgrade worker fails)
 *   upgrade_pending → uninstalled (reject upgrade and uninstall)
 *
 *   uninstalled → installed (reinstall)
 */
const VALID_TRANSITIONS: Record<string, readonly PluginStatus[]> = {
  installed: ["ready", "error", "uninstalled"],
  ready: ["ready", "disabled", "error", "upgrade_pending", "uninstalled"],
  disabled: ["ready", "uninstalled"],
  error: ["ready", "uninstalled"],
  upgrade_pending: ["ready", "error", "uninstalled"],
  uninstalled: ["installed"], // reinstall
};

/**
 * Check whether a transition from `from` → `to` is valid.
 */
function isValidTransition(from: PluginStatus, to: PluginStatus): boolean {
  return VALID_TRANSITIONS[from]?.includes(to) ?? false;
}

// ---------------------------------------------------------------------------
// Lifecycle events
// ---------------------------------------------------------------------------

/**
 * Events emitted by the PluginLifecycleManager.
 * Consumers can subscribe to these for routing-table updates, UI refresh
 * notifications, and observability.
 */
export interface PluginLifecycleEvents {
  /** Emitted after a plugin is loaded (installed → ready). */
  "plugin.loaded": { pluginId: string; pluginKey: string };
  /** Emitted after a plugin transitions to ready (enabled). */
  "plugin.enabled": { pluginId: string; pluginKey: string };
  /** Emitted after a plugin is disabled (ready → disabled). */
  "plugin.disabled": { pluginId: string; pluginKey: string; reason?: string };
  /** Emitted after a plugin is unloaded (any → uninstalled). */
  "plugin.unloaded": { pluginId: string; pluginKey: string; removeData: boolean };
  /** Emitted on any status change. */
  "plugin.status_changed": {
    pluginId: string;
    pluginKey: string;
    previousStatus: PluginStatus;
    newStatus: PluginStatus;
  };
  /** Emitted when a plugin enters an error state. */
  "plugin.error": { pluginId: string; pluginKey: string; error: string };
  /** Emitted when a plugin enters upgrade_pending. */
  "plugin.upgrade_pending": { pluginId: string; pluginKey: string };
  /** Emitted when a plugin worker process has been started. */
  "plugin.worker_started": { pluginId: string; pluginKey: string };
  /** Emitted when a plugin worker process has been stopped. */
  "plugin.worker_stopped": { pluginId: string; pluginKey: string };
}

type LifecycleEventName = keyof PluginLifecycleEvents;
type LifecycleEventPayload<K extends LifecycleEventName> = PluginLifecycleEvents[K];

// ---------------------------------------------------------------------------
// PluginLifecycleManager
// ---------------------------------------------------------------------------

export interface PluginLifecycleManager {
  /**
   * Load a newly installed plugin – transitions `installed` → `ready`.
   *
   * This is called after the registry has persisted the initial install record.
   * The caller should have already spawned the worker and performed health
   * checks before calling this.  If the worker fails, call `markError` instead.
   */
  load(pluginId: string): Promise<PluginRecord>;

  /**
   * Enable a plugin that is in `disabled` or `error` state. A parked
   * (`upgrade_pending`) plugin is rejected: only the board approval moves it on.
   * Transitions → `ready`.
   */
  enable(pluginId: string): Promise<PluginRecord>;

  /**
   * Disable a running plugin.
   * Transitions `ready` → `disabled`.
   */
  disable(pluginId: string, reason?: string): Promise<PluginRecord>;

  /**
   * Unload (uninstall) a plugin from any active state.
   * Transitions → `uninstalled`.
   *
   * When `removeData` is true, the plugin row and cascaded config are
   * hard-deleted.  Otherwise a soft-delete sets status to `uninstalled`.
   */
  unload(pluginId: string, removeData?: boolean): Promise<PluginRecord | null>;

  /**
   * Mark a plugin as errored (e.g. worker crash, health-check failure).
   * Transitions → `error`.
   */
  markError(pluginId: string, error: string): Promise<PluginRecord>;

  /**
   * Mark a plugin as requiring upgrade approval.
   * Transitions `ready` → `upgrade_pending`.
   */
  markUpgradePending(pluginId: string): Promise<PluginRecord>;

  /**
   * Upgrade a plugin to a newer version.
   * This is a placeholder that handles the lifecycle state transition.
   * The actual package installation is handled by plugin-loader.
   *
   * If the upgrade adds new capabilities, transitions to `upgrade_pending`.
   * Otherwise, transitions to `ready` directly.
   */
  upgrade(pluginId: string, version?: string): Promise<PluginRecord>;

  /**
   * Apply a board-approved capability escalation to a parked
   * (`upgrade_pending`) plugin: complete the upgrade in the loader (apply the
   * new version + capabilities, return to `ready`) and re-activate the worker.
   * Idempotent — a no-op if the plugin is not `upgrade_pending`.
   */
  completeUpgradeApproved(pluginId: string): Promise<PluginRecord>;

  /**
   * Restore a parked (`upgrade_pending`) plugin to `ready` after the board
   * rejected its capability escalation, then re-activate the worker at the
   * still-installed (pre-upgrade) version. Idempotent.
   */
  revertUpgradeRejected(
    pluginId: string,
    options?: { origin?: "upgrade" | "install" },
  ): Promise<PluginRecord>;

  /**
   * Start the worker process for a plugin that is already in `ready` state.
   *
   * This is used by the server startup orchestration to start workers for
   * plugins that were persisted as `ready`. It requires a `PluginWorkerManager`
   * to have been provided at construction time.
   *
   * @param pluginId - The UUID of the plugin to start
   * @param options  - Worker start options (entrypoint path, config, etc.)
   * @throws if no worker manager is configured or the plugin is not ready
   */
  startWorker(pluginId: string, options: WorkerStartOptions): Promise<void>;

  /**
   * Stop the worker process for a plugin without changing lifecycle state.
   *
   * This is used during server shutdown to gracefully stop all workers.
   * It does not transition the plugin state — plugins remain in their
   * current status so they can be restarted on next server boot.
   *
   * @param pluginId - The UUID of the plugin to stop
   */
  stopWorker(pluginId: string): Promise<void>;

  /**
   * Restart the worker process for a running plugin.
   *
   * Stops and re-starts the worker process. The plugin remains in `ready`
   * state throughout. This is typically called after a config change.
   *
   * @param pluginId - The UUID of the plugin to restart
   * @throws if no worker manager is configured or the plugin is not ready
   */
  restartWorker(pluginId: string): Promise<void>;

  /**
   * Get the current lifecycle state for a plugin.
   */
  getStatus(pluginId: string): Promise<PluginStatus | null>;

  /**
   * Check whether a transition is allowed from the plugin's current state.
   */
  canTransition(pluginId: string, to: PluginStatus): Promise<boolean>;

  /**
   * Subscribe to lifecycle events.
   */
  on<K extends LifecycleEventName>(
    event: K,
    listener: (payload: LifecycleEventPayload<K>) => void,
  ): void;

  /**
   * Unsubscribe from lifecycle events.
   */
  off<K extends LifecycleEventName>(
    event: K,
    listener: (payload: LifecycleEventPayload<K>) => void,
  ): void;

  /**
   * Subscribe to a lifecycle event once.
   */
  once<K extends LifecycleEventName>(
    event: K,
    listener: (payload: LifecycleEventPayload<K>) => void,
  ): void;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Options for constructing a PluginLifecycleManager.
 */
export interface PluginLifecycleManagerOptions {
  /** Plugin loader instance. Falls back to the default if omitted. */
  loader?: PluginLoader;

  /**
   * Worker process manager. When provided, lifecycle transitions that bring
   * a plugin online (load, enable, upgrade-to-ready) will start the worker
   * process, and transitions that take a plugin offline (disable, unload,
   * markError) will stop it.
   *
   * When omitted the lifecycle manager operates in state-only mode — the
   * caller is responsible for managing worker processes externally.
   */
  workerManager?: PluginWorkerManager;

  /**
   * In-process plugin event bus. When provided, a bare worker restart (the
   * fallback path taken when no runtime-activation services are wired in)
   * clears the plugin's stale event-bus subscriptions before bouncing the
   * worker, so the restarted worker's `setup()` re-subscription is the
   * authoritative final state rather than an accumulation on top of dead
   * subscriptions. Also used to log the re-established subscription count so a
   * detached relay is observable.
   */
  eventBus?: PluginEventBus;
}

/**
 * Create a PluginLifecycleManager.
 *
 * This service orchestrates plugin state transitions on top of the
 * `pluginRegistryService` (which handles raw DB persistence).  It enforces
 * the lifecycle state machine, emits events for downstream consumers
 * (routing tables, UI, observability), and manages worker processes via
 * the `PluginWorkerManager` when one is provided.
 *
 * Usage:
 * ```ts
 * const lifecycle = pluginLifecycleManager(db, {
 *   workerManager: createPluginWorkerManager(),
 * });
 * lifecycle.on("plugin.enabled", ({ pluginId }) => { ... });
 * await lifecycle.load(pluginId);
 * ```
 *
 * @see PLUGIN_SPEC.md §21.3 — `plugins.status` column
 * @see PLUGIN_SPEC.md §12 — Process Model
 */
async function retireConnectorConnectionsFor(db: Db, pluginKey: string): Promise<void> {
  const { retirePluginAppConnections } = await import("./plugin-app-catalog.js");
  await retirePluginAppConnections(db, pluginKey);
}

export function pluginLifecycleManager(
  db: Db,
  { loader, workerManager, eventBus }: PluginLifecycleManagerOptions = {},
): PluginLifecycleManager {
  const registry = pluginRegistryService(db);
  const retireConnectorConnections = (pluginKey: string) => retireConnectorConnectionsFor(db, pluginKey);
  /**
   * After a plugin's worker starts with possibly new code: refresh its
   * connector catalogs so declared tools and risks are current, and finish
   * carrying over legacy tool access recorded while it was not running.
   */
  function afterConnectorPluginActivated(pluginId: string, pluginKey: string) {
    void (async () => {
      const [{ refreshPluginConnectionCatalogs }, { completeLegacyPluginToolAccess }] = await Promise.all([
        import("./plugin-app-catalog.js"),
        import("./plugin-connector-legacy-access.js"),
      ]);
      await refreshPluginConnectionCatalogs(db, pluginKey);
      await completeLegacyPluginToolAccess(db, pluginKey);
    })().catch((error) => log.warn({ err: error, pluginId }, "Could not update plugin connectors after activation"));
  }
  const pluginLoaderInstance = loader ?? pluginLoader(db);
  const emitter = new EventEmitter();
  emitter.setMaxListeners(100); // plugins may have many listeners; 100 is a safe upper bound

  const log = logger.child({ service: "plugin-lifecycle" });

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  async function requirePlugin(pluginId: string): Promise<PluginRecord> {
    const plugin = await registry.getById(pluginId);
    if (!plugin) throw notFound(`Plugin not found: ${pluginId}`);
    return plugin as PluginRecord;
  }

  function assertTransition(plugin: PluginRecord, to: PluginStatus): void {
    if (!isValidTransition(plugin.status, to)) {
      throw badRequest(
        `Invalid lifecycle transition: ${plugin.status} → ${to} for plugin ${plugin.pluginKey}`,
      );
    }
  }

  async function transition(
    pluginId: string,
    to: PluginStatus,
    lastError: string | null = null,
    existingPlugin?: PluginRecord,
  ): Promise<PluginRecord> {
    const plugin = existingPlugin ?? await requirePlugin(pluginId);
    assertTransition(plugin, to);

    const previousStatus = plugin.status;

    const updated = await registry.updateStatus(pluginId, {
      status: to,
      lastError,
    });

    if (!updated) throw notFound(`Plugin not found after status update: ${pluginId}`);
    const result = updated as PluginRecord;

    log.info(
      { pluginId, pluginKey: result.pluginKey, from: previousStatus, to },
      `plugin lifecycle: ${previousStatus} → ${to}`,
    );

    // Emit the generic status_changed event
    emitter.emit("plugin.status_changed", {
      pluginId,
      pluginKey: result.pluginKey,
      previousStatus,
      newStatus: to,
    });

    return result;
  }

  function emitDomain(
    event: LifecycleEventName,
    payload: PluginLifecycleEvents[LifecycleEventName],
  ): void {
    emitter.emit(event, payload);
  }

  // -----------------------------------------------------------------------
  // Worker management helpers
  // -----------------------------------------------------------------------

  /**
   * Stop the worker for a plugin if one is running.
   * This is a best-effort operation — if no worker manager is configured
   * or no worker is running, it silently succeeds.
   */
  async function stopWorkerIfRunning(
    pluginId: string,
    pluginKey: string,
  ): Promise<void> {
    if (!workerManager) return;
    if (!workerManager.isRunning(pluginId) && !workerManager.getWorker(pluginId)) return;

    try {
      await workerManager.stopWorker(pluginId);
      log.info({ pluginId, pluginKey }, "plugin lifecycle: worker stopped");
      emitDomain("plugin.worker_stopped", { pluginId, pluginKey });
    } catch (err) {
      log.warn(
        { pluginId, pluginKey, err: err instanceof Error ? err.message : String(err) },
        "plugin lifecycle: failed to stop worker (best-effort)",
      );
    }
  }

  async function activateReadyPlugin(pluginId: string): Promise<void> {
    const supportsRuntimeActivation =
      typeof pluginLoaderInstance.hasRuntimeServices === "function"
      && typeof pluginLoaderInstance.loadSingle === "function";
    if (!supportsRuntimeActivation || !pluginLoaderInstance.hasRuntimeServices()) {
      return;
    }

    const loadResult = await pluginLoaderInstance.loadSingle(pluginId);
    if (!loadResult.success) {
      throw new Error(
        loadResult.error
        ?? `Failed to activate plugin ${loadResult.plugin.pluginKey}`,
      );
    }
  }

  async function deactivatePluginRuntime(
    pluginId: string,
    pluginKey: string,
  ): Promise<void> {
    const supportsRuntimeDeactivation =
      typeof pluginLoaderInstance.hasRuntimeServices === "function"
      && typeof pluginLoaderInstance.unloadSingle === "function";

    if (supportsRuntimeDeactivation && pluginLoaderInstance.hasRuntimeServices()) {
      await pluginLoaderInstance.unloadSingle(pluginId, pluginKey);
      return;
    }

    await stopWorkerIfRunning(pluginId, pluginKey);
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  return {
    // -- load -------------------------------------------------------------
    /**
     * load — Transitions a plugin to 'ready' status and starts its worker.
     *
     * This method is called after a plugin has been successfully installed and
     * validated. It marks the plugin as ready in the database and immediately
     * triggers the plugin loader to start the worker process.
     *
     * @param pluginId - The UUID of the plugin to load.
     * @returns The updated plugin record.
     */
    async load(pluginId: string): Promise<PluginRecord> {
      const result = await transition(pluginId, "ready");
      await activateReadyPlugin(pluginId);

      emitDomain("plugin.loaded", {
        pluginId,
        pluginKey: result.pluginKey,
      });
      emitDomain("plugin.enabled", {
        pluginId,
        pluginKey: result.pluginKey,
      });
      return result;
    },

    // -- enable -----------------------------------------------------------
    /**
     * enable — Re-enables a plugin that was previously in an error or upgrade state.
     *
     * Similar to load(), this method transitions the plugin to 'ready' and starts
     * its worker, but it specifically targets plugins that are currently disabled.
     *
     * @param pluginId - The UUID of the plugin to enable.
     * @returns The updated plugin record.
     */
    async enable(pluginId: string): Promise<PluginRecord> {
      const plugin = await requirePlugin(pluginId);

      // Only allow enabling from disabled or error. A parked plugin
      // (upgrade_pending) leaves that state only through the board approval
      // (approve -> completeUpgrade, reject -> revert). Enabling it would skip
      // the capability-escalation gate.
      if (plugin.status === "upgrade_pending") {
        throw badRequest(
          `Cannot enable plugin in status 'upgrade_pending'. ` +
            `The pending capability approval must be approved or rejected first.`,
        );
      }
      if (plugin.status !== "disabled" && plugin.status !== "error") {
        throw badRequest(
          `Cannot enable plugin in status '${plugin.status}'. ` +
            `Plugin must be in 'disabled' or 'error' status to be enabled.`,
        );
      }

      const result = await transition(pluginId, "ready", null, plugin);
      await activateReadyPlugin(pluginId);
      afterConnectorPluginActivated(pluginId, result.pluginKey);
      emitDomain("plugin.enabled", {
        pluginId,
        pluginKey: result.pluginKey,
      });
      return result;
    },

    // -- disable ----------------------------------------------------------
    async disable(pluginId: string, reason?: string): Promise<PluginRecord> {
      const plugin = await requirePlugin(pluginId);

      // Only allow disabling from ready state
      if (plugin.status !== "ready") {
        throw badRequest(
          `Cannot disable plugin in status '${plugin.status}'. ` +
            `Plugin must be in 'ready' status to be disabled.`,
        );
      }

      await deactivatePluginRuntime(pluginId, plugin.pluginKey);

      const result = await transition(pluginId, "disabled", reason ?? null, plugin);
      emitDomain("plugin.disabled", {
        pluginId,
        pluginKey: result.pluginKey,
        reason,
      });
      return result;
    },

    // -- unload -----------------------------------------------------------
    async unload(
      pluginId: string,
      removeData = false,
    ): Promise<PluginRecord | null> {
      const plugin = await requirePlugin(pluginId);

      // If already uninstalled and removeData, hard-delete
      if (plugin.status === "uninstalled") {
        // Finish any connector cleanup an earlier uninstall could not complete.
        await retireConnectorConnections(plugin.pluginKey);
        if (removeData) {
          await pluginLoaderInstance.cleanupInstallArtifacts(plugin);
          const deleted = await registry.uninstall(pluginId, true);
          log.info(
            { pluginId, pluginKey: plugin.pluginKey },
            "plugin lifecycle: hard-deleted already-uninstalled plugin",
          );
          emitDomain("plugin.unloaded", {
            pluginId,
            pluginKey: plugin.pluginKey,
            removeData: true,
          });
          return deleted as PluginRecord | null;
        }
        throw badRequest(
          `Plugin ${plugin.pluginKey} is already uninstalled. ` +
            `Use removeData=true to permanently delete it.`,
        );
      }

      await deactivatePluginRuntime(pluginId, plugin.pluginKey);
      await pluginLoaderInstance.cleanupInstallArtifacts(plugin);

      // Mark the plugin uninstalled first, so no new connector setup can
      // start. Then retire the connections made from its connector types:
      // rows stay for audit, archived, with grants revoked and owned
      // credentials deleted. A setup already in flight archives its own
      // connection (see tool-access). A failure is reported, and uninstalling
      // again finishes the cleanup; a hard delete happens only after it.
      let result = await registry.uninstall(pluginId, false);
      await retireConnectorConnections(plugin.pluginKey);
      if (removeData) result = await registry.uninstall(pluginId, true);


      log.info(
        { pluginId, pluginKey: plugin.pluginKey, removeData },
        `plugin lifecycle: ${plugin.status} → uninstalled${removeData ? " (hard delete)" : ""}`,
      );

      emitter.emit("plugin.status_changed", {
        pluginId,
        pluginKey: plugin.pluginKey,
        previousStatus: plugin.status,
        newStatus: "uninstalled" as PluginStatus,
      });

      emitDomain("plugin.unloaded", {
        pluginId,
        pluginKey: plugin.pluginKey,
        removeData,
      });

      return result as PluginRecord | null;
    },

    // -- markError --------------------------------------------------------
    async markError(pluginId: string, error: string): Promise<PluginRecord> {
      // Stop the worker — the plugin is in an error state and should not
      // continue running. The worker manager's auto-restart is disabled
      // because we are intentionally taking the plugin offline.
      const plugin = await requirePlugin(pluginId);
      await deactivatePluginRuntime(pluginId, plugin.pluginKey);

      const result = await transition(pluginId, "error", error, plugin);
      emitDomain("plugin.error", {
        pluginId,
        pluginKey: result.pluginKey,
        error,
      });
      return result;
    },

    // -- markUpgradePending -----------------------------------------------
    async markUpgradePending(pluginId: string): Promise<PluginRecord> {
      const plugin = await requirePlugin(pluginId);
      await deactivatePluginRuntime(pluginId, plugin.pluginKey);

      const result = await transition(pluginId, "upgrade_pending", null, plugin);
      emitDomain("plugin.upgrade_pending", {
        pluginId,
        pluginKey: result.pluginKey,
      });
      return result;
    },

    // -- upgrade ----------------------------------------------------------
    /**
     * Upgrade a plugin to a newer version by performing a package update and
     * managing the lifecycle state transition.
     *
     * Following PLUGIN_SPEC.md §25.3, the upgrade process:
     * 1. Stops the current worker process (if running).
     * 2. Fetches and validates the new plugin package via the `PluginLoader`.
     * 3. Compares the capabilities declared in the new manifest against the old one.
     * 4. If new capabilities are added, transitions the plugin to `upgrade_pending`
     *    to await operator approval (worker stays stopped).
     * 5. If no new capabilities are added, transitions the plugin back to `ready`
     *    with the updated version and manifest metadata.
     *
     * @param pluginId - The UUID of the plugin to upgrade.
     * @param version - Optional target version specifier.
     * @returns The updated `PluginRecord`.
     * @throws {BadRequest} If the plugin is not in a ready or upgrade_pending state.
     */
    async upgrade(pluginId: string, version?: string): Promise<PluginRecord> {
      const plugin = await requirePlugin(pluginId);

      // Can only upgrade plugins that are ready or already in upgrade_pending
      if (plugin.status !== "ready" && plugin.status !== "upgrade_pending") {
        throw badRequest(
          `Cannot upgrade plugin in status '${plugin.status}'. ` +
            `Plugin must be in 'ready' or 'upgrade_pending' status to be upgraded.`,
        );
      }

      log.info(
        { pluginId, pluginKey: plugin.pluginKey, targetVersion: version },
        "plugin lifecycle: upgrade requested",
      );

      await deactivatePluginRuntime(pluginId, plugin.pluginKey);

      // SECURITY-CRITICAL: delegate to the loader, which owns the
      //    capability-escalation gate — a cap-escalating upgrade is *parked* in
      //    `upgrade_pending` (filing a board approval via the injected gateway, or
      //    throwing when no gateway is wired — fail closed); a non-escalating
      //    upgrade is applied in place and the row is left `ready` with the new
      //    version/manifest. We consume that result rather than re-deciding the
      //    escalation here, so there is a single source of truth.
      const result = await pluginLoaderInstance.upgradePlugin(pluginId, { version });

      log.info(
        {
          pluginId,
          pluginKey: plugin.pluginKey,
          oldVersion: result.oldManifest.version,
          newVersion: result.newManifest.version,
          status: result.status,
          addedCapabilities: result.addedCapabilities,
          approvalId: result.approvalId,
        },
        "plugin lifecycle: loader upgrade resolved",
      );

      if (result.status === "upgrade_pending") {
        // Loader already parked the row + filed the approval; worker stays
        // stopped pending the board decision. Surface the domain event.
        const parked = await requirePlugin(pluginId);
        // Keep the PREVIOUS version running while approval is pending (the
        // approval notice may travel through this very plugin). Best-effort.
        try {
          await pluginLoaderInstance.loadSingle(pluginId, { allowUpgradePending: true });
          log.info(
            { pluginId, pluginKey: parked.pluginKey, version: parked.version },
            "plugin lifecycle: upgrade parked — previous version kept running pending approval",
          );
        } catch (err) {
          log.warn(
            { pluginId, pluginKey: parked.pluginKey, err: String(err) },
            "plugin lifecycle: upgrade parked and previous version failed to restart",
          );
        }
        emitDomain("plugin.upgrade_pending", {
          pluginId,
          pluginKey: parked.pluginKey,
        });
        return parked;
      }

      // Non-escalating upgrade applied in place — bring the worker back online.
      const updated = await requirePlugin(pluginId);
      await activateReadyPlugin(pluginId);
      afterConnectorPluginActivated(pluginId, updated.pluginKey);
      emitDomain("plugin.loaded", { pluginId, pluginKey: updated.pluginKey });
      emitDomain("plugin.enabled", { pluginId, pluginKey: updated.pluginKey });
      return updated;
    },

    // -- completeUpgradeApproved ------------------------------------------
    async completeUpgradeApproved(pluginId: string): Promise<PluginRecord> {
      const before = await requirePlugin(pluginId);
      if (before.status !== "upgrade_pending") {
        log.info(
          { pluginId, pluginKey: before.pluginKey, status: before.status },
          "plugin lifecycle: completeUpgradeApproved called on a plugin that is not upgrade_pending — no-op",
        );
        return before;
      }

      // Loader applies the new version + capabilities and returns to `ready`.
      const upgraded = (await pluginLoaderInstance.completeUpgrade(pluginId)) as PluginRecord;

      log.info(
        {
          pluginId,
          pluginKey: upgraded.pluginKey,
          version: upgraded.version,
        },
        "plugin lifecycle: parked upgrade approved — applied and returning to ready",
      );

      // Best-effort worker re-activation: the DB state transition is the source
      // of truth, so an activation failure must not unwind the approved upgrade.
      try {
        await activateReadyPlugin(pluginId);
        afterConnectorPluginActivated(pluginId, upgraded.pluginKey);
        emitDomain("plugin.loaded", { pluginId, pluginKey: upgraded.pluginKey });
        emitDomain("plugin.enabled", { pluginId, pluginKey: upgraded.pluginKey });
      } catch (err) {
        log.warn(
          { pluginId, pluginKey: upgraded.pluginKey, err: String(err) },
          "plugin lifecycle: upgrade applied but worker re-activation failed — plugin is ready but stopped",
        );
      }

      return upgraded;
    },

    // -- revertUpgradeRejected -------------------------------------------
    async revertUpgradeRejected(
      pluginId: string,
      options: { origin?: "upgrade" | "install" } = {},
    ): Promise<PluginRecord> {
      const before = await requirePlugin(pluginId);
      if (before.status !== "upgrade_pending") {
        log.info(
          { pluginId, pluginKey: before.pluginKey, status: before.status },
          "plugin lifecycle: revertUpgradeRejected called on a plugin that is not upgrade_pending — no-op",
        );
        return before;
      }

      // Parking never mutated version/manifest/caps, so this only restores the
      // lifecycle status to `ready` at the still-installed version.
      const reverted = (await pluginLoaderInstance.revertPendingUpgrade(pluginId, options)) as PluginRecord;

      // A rejected install/reinstall stays inactive: no worker activation.
      if (options.origin === "install") {
        log.info(
          { pluginId, pluginKey: reverted.pluginKey, status: reverted.status },
          "plugin lifecycle: parked install rejected — plugin left inactive",
        );
        return reverted;
      }

      log.info(
        { pluginId, pluginKey: reverted.pluginKey, version: reverted.version },
        "plugin lifecycle: parked upgrade rejected — restored to ready",
      );

      try {
        await activateReadyPlugin(pluginId);
        emitDomain("plugin.loaded", { pluginId, pluginKey: reverted.pluginKey });
        emitDomain("plugin.enabled", { pluginId, pluginKey: reverted.pluginKey });
      } catch (err) {
        log.warn(
          { pluginId, pluginKey: reverted.pluginKey, err: String(err) },
          "plugin lifecycle: upgrade reverted but worker re-activation failed — plugin is ready but stopped",
        );
      }

      return reverted;
    },

    // -- startWorker ------------------------------------------------------
    async startWorker(
      pluginId: string,
      options: WorkerStartOptions,
    ): Promise<void> {
      if (!workerManager) {
        throw badRequest(
          "Cannot start worker: no PluginWorkerManager is configured. " +
            "Provide a workerManager option when constructing the lifecycle manager.",
        );
      }

      const plugin = await requirePlugin(pluginId);
      if (plugin.status !== "ready") {
        throw badRequest(
          `Cannot start worker for plugin in status '${plugin.status}'. ` +
            `Plugin must be in 'ready' status.`,
        );
      }

      log.info(
        { pluginId, pluginKey: plugin.pluginKey },
        "plugin lifecycle: starting worker",
      );

      await workerManager.startWorker(pluginId, options);
      emitDomain("plugin.worker_started", {
        pluginId,
        pluginKey: plugin.pluginKey,
      });
      afterConnectorPluginActivated(pluginId, plugin.pluginKey);

      log.info(
        { pluginId, pluginKey: plugin.pluginKey },
        "plugin lifecycle: worker started",
      );
    },

    // -- stopWorker -------------------------------------------------------
    async stopWorker(pluginId: string): Promise<void> {
      if (!workerManager) return; // No worker manager — nothing to stop

      const plugin = await requirePlugin(pluginId);
      await stopWorkerIfRunning(pluginId, plugin.pluginKey);
    },

    // -- restartWorker ----------------------------------------------------
    async restartWorker(pluginId: string): Promise<void> {
      if (!workerManager) {
        throw badRequest(
          "Cannot restart worker: no PluginWorkerManager is configured.",
        );
      }

      const plugin = await requirePlugin(pluginId);
      if (plugin.status !== "ready") {
        throw badRequest(
          `Cannot restart worker for plugin in status '${plugin.status}'. ` +
            `Plugin must be in 'ready' status.`,
        );
      }

      const handle = workerManager.getWorker(pluginId);
      if (!handle) {
        throw badRequest(
          `Cannot restart worker for plugin "${plugin.pluginKey}": no worker is running.`,
        );
      }

      const supportsRuntimeActivation =
        typeof pluginLoaderInstance.hasRuntimeServices === "function"
        && typeof pluginLoaderInstance.loadSingle === "function"
        && typeof pluginLoaderInstance.unloadSingle === "function"
        && pluginLoaderInstance.hasRuntimeServices();

      if (supportsRuntimeActivation) {
        log.info(
          { pluginId, pluginKey: plugin.pluginKey },
          "plugin lifecycle: reloading plugin (re-reading manifest, re-applying pending migrations, restarting worker)",
        );

        // Full deactivate+reactivate cycle (not just `handle.restart()`) so that:
        //   - the manifest is re-read from disk, picking up newly declared
        //     `migrations/*.sql` files and any other manifest changes,
        //   - `applyMigrations` runs idempotently against the up-to-date
        //     migrations directory — pending migrations get applied, already-
        //     applied ones are skipped via the `pluginMigrations` table,
        //   - the worker subprocess is replaced with one loading the freshly
        //     built bundle.
        //
        // Bouncing the worker process alone (`handle.restart()`) leaves plugin
        // schema out of sync with worker code whenever a hot reload adds a new
        // migration, which makes downstream queries fail against missing tables.
        await deactivatePluginRuntime(pluginId, plugin.pluginKey);
        await activateReadyPlugin(pluginId);
        afterConnectorPluginActivated(pluginId, plugin.pluginKey);
      } else {
        // No runtime activation services wired in (e.g. state-only test harness,
        // or a host whose lifecycle manager was not given the runtime-services
        // loader) — fall back to a bare worker subprocess bounce.
        log.info(
          { pluginId, pluginKey: plugin.pluginKey },
          "plugin lifecycle: restarting worker (runtime services unavailable; skipping migration re-apply)",
        );

        // Clear the plugin's existing event-bus subscriptions BEFORE
        // bouncing the worker. The restarted worker re-declares its
        // subscriptions during setup() (`ctx.events.on` -> `events.subscribe`),
        // so this clear makes that re-subscription the authoritative final
        // state instead of accumulating a fresh set on top of the now-dead
        // ones (which would fan out every relayed event N times after N
        // restarts).
        //
        // Crucially we do NOT emit `plugin.worker_stopped` here. That event is
        // wired to the host-service cleanup controller, whose disposer calls
        // `services.dispose()` -> `scopedBus.clear()`. Because a bare bounce
        // reuses the SAME host-services object (handlers are not rebuilt the
        // way the loader path rebuilds them), emitting it AFTER the restart
        // tore down the subscriptions the new worker had just re-established —
        // detaching the relay — and set the `disposed` flag, which would then
        // reject the worker's later host calls (e.g. sendMessage). Host
        // services must outlive a worker process bounce.
        eventBus?.clearPlugin(plugin.pluginKey);
        await handle.restart();
        emitDomain("plugin.worker_started", { pluginId, pluginKey: plugin.pluginKey });

        // The restarted worker boots with the empty bootstrap config, exactly
        // like a fresh activation. Replay stored company configs through the
        // loader's shared delivery helper so a bare bounce (e.g. a dev-watcher
        // file-change restart) never leaves the worker unconfigured.
        let configRows: Awaited<ReturnType<typeof registry.listConfigs>> = [];
        try {
          configRows = await registry.listConfigs(pluginId);
        } catch (listErr) {
          log.warn(
            {
              pluginId,
              pluginKey: plugin.pluginKey,
              err: listErr instanceof Error ? listErr.message : String(listErr),
            },
            "plugin lifecycle: could not list stored configs after worker restart; worker keeps empty config",
          );
        }
        await deliverStoredPluginConfig({
          workerManager,
          pluginId,
          pluginKey: plugin.pluginKey,
          configRows,
          log,
        });

        if (eventBus) {
          const eventSubscriptions = eventBus.subscriptionCount(plugin.pluginKey);
          if (eventSubscriptions === 0) {
            log.warn(
              { pluginId, pluginKey: plugin.pluginKey, eventSubscriptions },
              "plugin lifecycle: worker restarted but no event subscriptions were re-established — board-event relay is detached",
            );
          } else {
            log.info(
              { pluginId, pluginKey: plugin.pluginKey, eventSubscriptions },
              "plugin lifecycle: worker restarted, event subscriptions re-established",
            );
          }
        }
        afterConnectorPluginActivated(pluginId, plugin.pluginKey);
      }

      log.info(
        { pluginId, pluginKey: plugin.pluginKey },
        "plugin lifecycle: plugin reloaded",
      );
    },

    // -- getStatus --------------------------------------------------------
    async getStatus(pluginId: string): Promise<PluginStatus | null> {
      const plugin = await registry.getById(pluginId);
      return plugin?.status ?? null;
    },

    // -- canTransition ----------------------------------------------------
    async canTransition(pluginId: string, to: PluginStatus): Promise<boolean> {
      const plugin = await registry.getById(pluginId);
      if (!plugin) return false;
      return isValidTransition(plugin.status, to);
    },

    // -- Event subscriptions ----------------------------------------------
    on(event, listener) {
      emitter.on(event, listener);
    },

    off(event, listener) {
      emitter.off(event, listener);
    },

    once(event, listener) {
      emitter.once(event, listener);
    },
  };
}
