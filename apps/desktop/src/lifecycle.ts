import type { ActiveTasksReport } from './daemon-manager.js';

export interface LifecycleHooks {
  showWindow(): void;
  hideWindow(): void;
  checkActiveTasks(): Promise<ActiveTasksReport>;
  confirmQuitWithActiveTasks(report: ActiveTasksReport): Promise<boolean>;
  shutdown(): Promise<void>;
  exitApp(): void;
}

export interface WindowCloseDecision {
  preventDefault: boolean;
}

export interface QuitRequestResult {
  allowed: boolean;
  reason?: 'cancelled_by_user' | 'in_progress';
}

/**
 * Platform-independent desktop window & quit lifecycle controller (ADR 0008):
 * - Closing the window hides it to background so running tasks continue uninterrupted.
 * - Re-activating or launching a second instance restores the existing window.
 * - Explicitly quitting checks for active tasks; if any are running (or status cannot
 *   be confirmed), prompts the user and allows cancelling quit without interrupting tasks.
 */
export class DesktopLifecycleController {
  private readonly hooks: LifecycleHooks;
  private isQuitting = false;
  private quitInFlight = false;

  constructor(hooks: LifecycleHooks) {
    this.hooks = hooks;
  }

  getIsQuitting(): boolean {
    return this.isQuitting;
  }

  handleWindowClose(): WindowCloseDecision {
    if (this.isQuitting) {
      return { preventDefault: false };
    }
    this.hooks.hideWindow();
    return { preventDefault: true };
  }

  handleActivateOrSecondInstance(): void {
    this.hooks.showWindow();
  }

  async requestQuit(): Promise<QuitRequestResult> {
    if (this.isQuitting) {
      return { allowed: true };
    }
    if (this.quitInFlight) {
      return { allowed: false, reason: 'in_progress' };
    }

    this.quitInFlight = true;
    try {
      const report = await this.hooks.checkActiveTasks();
      if (report.activeCount > 0 || report.checkFailed) {
        const confirmed = await this.hooks.confirmQuitWithActiveTasks(report);
        if (!confirmed) {
          return { allowed: false, reason: 'cancelled_by_user' };
        }
      }

      this.isQuitting = true;
      await this.hooks.shutdown();
      this.hooks.exitApp();
      return { allowed: true };
    } finally {
      this.quitInFlight = false;
    }
  }
}
