import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  powerMonitor,
  safeStorage,
  shell,
  Tray,
  type IpcMainInvokeEvent,
} from 'electron';
import { createDesktopBrokerServices } from './broker-client-config-bridge.js';
import {
  DesktopChangeDecisionCoordinator,
  type AuthoritativeChangeApprovalRecord,
  type AuthoritativeDaemonSnapshot,
} from './change-decision-coordinator.js';
import {
  DesktopChangeTrackCoordinator,
  type TrackAuthoritativeSnapshot,
} from './change-track-coordinator.js';
import { isFullTrackDecisionClient } from './isolated-change-decision-bridge.js';
import { resolveDesktopConfig, type DesktopConfig } from './config.js';
import { DaemonManager, type ActiveTasksReport } from './daemon-manager.js';
import { DesktopGitHubAuthCoordinator } from './github-auth-coordinator.js';
import { DesktopGitHubBotCoordinator } from './github-bot-coordinator.js';
import { isTrustedMainWindowIpcEvent, parseGitHubAuthAction } from './ipc-guard.js';
import { DesktopLifecycleController } from './lifecycle.js';
import {
  buildInitialWindowUrl,
  isAllowedDesktopNavigation,
  isSafeExternalUrl,
} from './navigation-guard.js';
import { evaluateSmokeResult, type RendererSmokeSnapshot } from './smoke-check.js';
import { buildDesktopSystemAuthStatus } from './system-auth.js';
import { startUiBridgeServer, type RunningUiBridgeServer } from './ui-bridge-server.js';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD_PATH = path.join(CURRENT_DIR, 'preload.cjs');

// 16x16 minimal Quest tray icon (PNG data URL, avoids external binary asset dependencies).
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAWElEQVR42mNgGGjACOQ/gPgjEJuR0A5GIGbEpxcZ/EdmM+LT/5+BjQ2f/v9MbGz49P9nYGP7j8wmoR3MwMzMzPD///9BbxmQ7Y1vACjN8J+NjQ2v/iEHAMu2EwJ59jX5AAAAAElFTkSuQmCC';

const config: DesktopConfig = resolveDesktopConfig({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
});

// Isolate userData BEFORE requesting the single-instance lock so dev instances
// and the stable installation each own an independent lock and storage directory (ADR 0008).
fs.mkdirSync(config.userDataDir, { recursive: true });
app.setPath('userData', config.userDataDir);

if (config.headless || config.disableGpu) {
  app.disableHardwareAcceleration();
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let daemonManager: DaemonManager | null = null;
let uiBridge: RunningUiBridgeServer | null = null;
let lifecycle: DesktopLifecycleController | null = null;
let shuttingDown = false;

const githubAuthCoordinator = new DesktopGitHubAuthCoordinator({
  platform: config.platform,
  // Fail-closed by default until Track A OS-isolated credential service is wired in.
  service: null,
  isWindowAlive: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
  getActiveSessionId: () => daemonManager?.getSessionId(),
  verifyActiveSession: (signal) =>
    daemonManager ? daemonManager.verifyHumanSession(signal) : Promise.resolve({ valid: false }),
});

const githubBotCoordinator = new DesktopGitHubBotCoordinator({
  platform: config.platform,
  service: null,
  isWindowAlive: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
  getActiveSessionId: () => daemonManager?.getSessionId(),
  verifyActiveSession: (signal) =>
    daemonManager ? daemonManager.verifyHumanSession(signal) : Promise.resolve({ valid: false }),
  selectPemFile: async ({ title }) => {
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const dialogOpts: Electron.OpenDialogOptions = {
      title,
      properties: ['openFile'],
      filters: [{ name: 'GitHub App Private Key (PEM)', extensions: ['pem'] }],
    };
    const result = owner
      ? await dialog.showOpenDialog(owner, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  },
  confirmStagedPemHandoff: async ({ title, message, detail }) => {
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const msgOpts: Electron.MessageBoxOptions = {
      type: 'question',
      title,
      message,
      detail,
      buttons: ['确认并核验', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const result = owner
      ? await dialog.showMessageBox(owner, msgOpts)
      : await dialog.showMessageBox(msgOpts);
    return result.response === 0;
  },
});

const changeTrackCoordinator = new DesktopChangeTrackCoordinator({
  platform: config.platform,
  client: null,
  isManagedDaemon: () => daemonManager?.isManaged() ?? false,
  isWindowAlive: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
  getActiveSessionId: () => daemonManager?.getSessionId(),
  verifyActiveSession: (signal) =>
    daemonManager ? daemonManager.verifyHumanSession(signal) : Promise.resolve({ valid: false }),
  rotateHumanSession: (signal) =>
    daemonManager ? daemonManager.rotateHumanSession(signal) : Promise.resolve({ valid: false }),
  getBotStatus: () => githubBotCoordinator.getGitHubBotStatus(),
  readAuthoritativeSnapshot: (signal) =>
    daemonManager
      ? daemonManager.readAuthoritativeSnapshot<TrackAuthoritativeSnapshot>(signal)
      : Promise.resolve(null),
  selectReviewerNative: async (prompt) => {
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const options: Electron.MessageBoxOptions = {
      type: 'question',
      title: prompt.title,
      message: prompt.message,
      detail: prompt.detail,
      buttons: [...prompt.buttons],
      defaultId: prompt.defaultId,
      cancelId: prompt.cancelId,
      noLink: true,
    };
    const result = owner
      ? await dialog.showMessageBox(owner, options)
      : await dialog.showMessageBox(options);
    return prompt.buttonProfileIds[result.response] ?? 'cancel';
  },
  submitDaemonTrack: (input) =>
    daemonManager
      ? daemonManager.submitTrackChange(input)
      : Promise.resolve({ ok: false, message: 'Daemon 未就绪' }),
});

const changeDecisionCoordinator = new DesktopChangeDecisionCoordinator({
  platform: config.platform,
  client: null,
  isWindowAlive: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
  getActiveSessionId: () => daemonManager?.getSessionId(),
  verifyActiveSession: (signal) =>
    daemonManager ? daemonManager.verifyHumanSession(signal) : Promise.resolve({ valid: false }),
  ensureSessionLinked: (signal) => changeTrackCoordinator.ensureSessionLinked(signal),
  readAuthoritativeSnapshot: (signal) =>
    daemonManager
      ? daemonManager.readAuthoritativeSnapshot<AuthoritativeDaemonSnapshot>(signal)
      : Promise.resolve(null),
  submitDaemonApproval: (input) =>
    daemonManager
      ? daemonManager.submitChangeApproval<AuthoritativeChangeApprovalRecord>(input)
      : Promise.resolve({ ok: false, definitiveNonWrite: true, message: 'Daemon 未就绪' }),
  confirmNative: async (prompt) => {
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const options: Electron.MessageBoxOptions = {
      type: 'question',
      title: prompt.title,
      message: prompt.message,
      detail: prompt.detail,
      buttons: [...prompt.buttons],
      defaultId: prompt.defaultId,
      cancelId: prompt.cancelId,
      noLink: true,
    };
    const result = owner
      ? await dialog.showMessageBox(owner, options)
      : await dialog.showMessageBox(options);
    return prompt.buttonDecisions[result.response] ?? 'cancel';
  },
});

function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  const windowAlive = Boolean(mainWindow && !mainWindow.isDestroyed());
  const mainWindowWebContentsId = windowAlive && mainWindow ? mainWindow.webContents.id : null;
  return isTrustedMainWindowIpcEvent(event, {
    allowedOrigin: uiBridge?.baseUrl,
    mainWindowAlive: windowAlive,
    mainWindowWebContentsId,
  });
}

function registerNarrowIpcHandlers(): void {
  ipcMain.handle('quest:runtime-info', (event) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return {
      mode: config.mode,
      profile: config.profile,
      platform: config.platform,
    };
  });

  ipcMain.handle('quest:system-auth-status', (event) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    let encryptionAvailable = false;
    try {
      encryptionAvailable = safeStorage.isEncryptionAvailable();
    } catch {
      encryptionAvailable = false;
    }
    return buildDesktopSystemAuthStatus(config.platform, encryptionAvailable);
  });

  ipcMain.handle('quest:github-auth-status', async (event) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return githubAuthCoordinator.getGitHubAuthStatus();
  });

  ipcMain.handle('quest:github-auth-request', async (event, rawAction: unknown) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    const action = parseGitHubAuthAction(rawAction);
    if (!action) {
      throw new Error('Invalid authorization action');
    }
    return githubAuthCoordinator.requestGitHubAuthorization(action);
  });

  ipcMain.handle('quest:github-bot-status', async (event) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return githubBotCoordinator.getGitHubBotStatus();
  });

  ipcMain.handle('quest:github-bot-verify-human', async (event) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return githubBotCoordinator.verifyHuman();
  });

  ipcMain.handle('quest:github-bot-import-bind', async (event, rawInput: unknown) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return githubBotCoordinator.importAndBind(rawInput);
  });

  ipcMain.handle('quest:github-bot-rotate-key', async (event, rawInput: unknown) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return githubBotCoordinator.rotateKey(rawInput);
  });

  ipcMain.handle('quest:github-bot-unbind', async (event, rawInput: unknown) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return githubBotCoordinator.unbind(rawInput);
  });

  ipcMain.handle('quest:change-decision-status', async (event) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return changeDecisionCoordinator.getStatus();
  });

  ipcMain.handle('quest:change-confirm-approve', async (event, rawInput: unknown) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return changeDecisionCoordinator.confirmAndApprove(rawInput);
  });

  ipcMain.handle('quest:change-retry-pending-revoke', async (event, rawInput: unknown) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return changeDecisionCoordinator.retryPendingRevocation(rawInput);
  });

  ipcMain.handle('quest:change-prepare-and-track', async (event, rawInput: unknown) => {
    if (!isTrustedSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return changeTrackCoordinator.prepareAndTrack(rawInput);
  });

  ipcMain.handle(
    'quest:select-directory',
    async (event, rawOptions?: { title?: unknown; defaultPath?: unknown }) => {
      if (!isTrustedSender(event)) {
        throw new Error('Untrusted IPC sender');
      }
      const title =
        typeof rawOptions?.title === 'string' && rawOptions.title.trim()
          ? rawOptions.title.trim().slice(0, 120)
          : '选择项目目录';
      const defaultPath =
        typeof rawOptions?.defaultPath === 'string' && rawOptions.defaultPath.trim()
          ? rawOptions.defaultPath.trim().slice(0, 1024)
          : undefined;

      const owner = BrowserWindow.fromWebContents(event.sender) ?? mainWindow ?? undefined;
      const dialogOpts: Electron.OpenDialogOptions = {
        title,
        defaultPath,
        properties: ['openDirectory', 'createDirectory'],
      };
      const result = owner
        ? await dialog.showOpenDialog(owner, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts);
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      return result.filePaths[0];
    },
  );
}

function buildQuitPromptDetail(report: ActiveTasksReport): string {
  if (report.checkFailed) {
    return '当前无法确认后台是否有正在执行的 Agent 任务。确认退出将停止本桌面端托管的 Quest 服务。';
  }
  const preview = report.activeTaskTitles.slice(0, 5).map((t) => `• ${t}`).join('\n');
  const extra =
    report.activeTaskTitles.length > 5
      ? `\n… 以及另外 ${report.activeTaskTitles.length - 5} 个任务`
      : '';
  return `当前有 ${report.activeCount} 个任务正在后台执行：\n${preview}${extra}\n\n确认退出将停止本桌面端托管的 Quest 服务并中断执行中的回合。`;
}

async function confirmQuitDialog(report: ActiveTasksReport): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    title: '确认退出 Quest',
    message: report.checkFailed
      ? '无法确认后台任务状态，是否仍要退出 Quest？'
      : `仍有 ${report.activeCount} 个任务正在运行，是否退出 Quest？`,
    detail: buildQuitPromptDetail(report),
    buttons: ['取消（保持后台运行）', '确认退出'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  const result = owner
    ? await dialog.showMessageBox(owner, options)
    : await dialog.showMessageBox(options);
  return result.response === 1;
}

function ensureMainWindow(): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow;
  }
  if (!uiBridge || !daemonManager) {
    throw new Error('Desktop services are not initialized');
  }

  const smokeBackgroundShow =
    Boolean(process.env.QUEST_DESKTOP_SMOKE_FILE?.trim()) && !config.headless;

  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    show: !config.headless && !smokeBackgroundShow,
    focusable: !smokeBackgroundShow,
    title: config.mode === 'dev' ? `Quest (Dev · ${config.profile})` : 'Quest',
    webPreferences: {
      preload: PRELOAD_PATH,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
    },
  });

  const allowedOrigin = uiBridge.baseUrl;

  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedDesktopNavigation(targetUrl, allowedOrigin)) {
      event.preventDefault();
      if (isSafeExternalUrl(targetUrl)) {
        void shell.openExternal(targetUrl);
      }
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.on('close', (event) => {
    const decision = lifecycle?.handleWindowClose();
    if (decision?.preventDefault) {
      event.preventDefault();
    }
  });

  win.webContents.on('did-start-navigation', (_event, _targetUrl, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      githubAuthCoordinator.handleMainDocumentReloaded();
      githubBotCoordinator.handleMainDocumentReloaded();
      changeDecisionCoordinator.handleMainDocumentReloaded();
    }
  });

  win.webContents.on('did-navigate', (_event, targetUrl) => {
    if (!isAllowedDesktopNavigation(targetUrl, allowedOrigin)) {
      githubAuthCoordinator.handleWindowDestroyed();
      githubBotCoordinator.handleWindowDestroyed();
      changeDecisionCoordinator.handleWindowDestroyed();
      void changeTrackCoordinator.handleWindowDestroyed();
    }
  });

  win.webContents.on('render-process-gone', () => {
    githubAuthCoordinator.handleWindowDestroyed();
    githubBotCoordinator.handleWindowDestroyed();
    changeDecisionCoordinator.handleWindowDestroyed();
    void changeTrackCoordinator.handleWindowDestroyed();
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      githubAuthCoordinator.handleWindowDestroyed();
      githubBotCoordinator.handleWindowDestroyed();
      changeDecisionCoordinator.handleWindowDestroyed();
      void changeTrackCoordinator.handleWindowDestroyed();
    }
  });

  const initialUrl = buildInitialWindowUrl(uiBridge.baseUrl, daemonManager.getSessionToken());
  void win.loadURL(initialUrl);
  if (smokeBackgroundShow) {
    win.showInactive();
  }

  mainWindow = win;
  return win;
}

function showAndFocusMainWindow(): void {
  const win = ensureMainWindow();
  if (win.isMinimized()) {
    win.restore();
  }
  win.show();
  win.focus();
}

function setupTrayAndMenus(): void {
  const menuTemplate: Electron.MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin'
      ? [
          {
            label: app.name,
            submenu: [
              {
                label: '打开 Quest',
                click: () => lifecycle?.handleActivateOrSecondInstance(),
              },
              { type: 'separator' as const },
              {
                label: '退出 Quest',
                accelerator: 'CommandOrControl+Q',
                click: () => {
                  void lifecycle?.requestQuit();
                },
              },
            ],
          },
        ]
      : []),
    {
      label: '文件',
      submenu: [
        {
          label: '打开主窗口',
          click: () => lifecycle?.handleActivateOrSecondInstance(),
        },
        {
          label: '隐藏到后台',
          accelerator: 'CommandOrControl+W',
          click: () => mainWindow?.hide(),
        },
        { type: 'separator' },
        {
          label: '退出 Quest',
          accelerator: 'CommandOrControl+Q',
          click: () => {
            void lifecycle?.requestQuit();
          },
        },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        ...(config.mode === 'dev' ? [{ role: 'toggleDevTools' as const }] : []),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate));

  if (config.headless) {
    return;
  }

  try {
    const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
    tray = new Tray(icon);
    tray.setToolTip(config.mode === 'dev' ? `Quest Dev (${config.profile})` : 'Quest');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: '打开 Quest',
          click: () => lifecycle?.handleActivateOrSecondInstance(),
        },
        { type: 'separator' },
        {
          label: '退出 Quest',
          click: () => {
            void lifecycle?.requestQuit();
          },
        },
      ]),
    );
    tray.on('click', () => {
      lifecycle?.handleActivateOrSecondInstance();
    });
  } catch {
    // Tray may be unavailable in minimal Linux desktop environments; window menu remains functional.
    tray = null;
  }
}

async function shutdownAll(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  githubAuthCoordinator.shutdown();
  githubBotCoordinator.shutdown();
  changeDecisionCoordinator.shutdown();
  await changeTrackCoordinator.shutdown();
  if (tray) {
    tray.destroy();
    tray = null;
  }
  if (uiBridge) {
    await uiBridge.close().catch(() => {});
    uiBridge = null;
  }
  if (daemonManager) {
    await daemonManager.stop().catch(() => {});
    daemonManager = null;
  }
}

async function runOptionalSmokeCheck(win: BrowserWindow): Promise<void> {
  const smokeFile = process.env.QUEST_DESKTOP_SMOKE_FILE?.trim();
  if (!smokeFile) return;

  const parsedTimeout = Number(process.env.QUEST_DESKTOP_SMOKE_TIMEOUT_MS ?? '12000');
  const smokeTimeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout >= 200 ? parsedTimeout : 12000;

  const homePath = app.getPath('home');
  const dbIsolated =
    path.resolve(config.dbPath) !== path.resolve(path.join(homePath, '.quest', 'quest.sqlite'));
  const credentialsIsolated =
    path.resolve(config.credentialsPath) !==
    path.resolve(path.join(homePath, '.quest', 'credentials.json'));

  let report: Partial<RendererSmokeSnapshot> = {};
  let evaluation = evaluateSmokeResult({
    daemonManaged: daemonManager?.isManaged() ?? false,
    daemonConnected: Boolean(daemonManager?.getBaseUrl()),
    dbIsolated,
    credentialsIsolated,
    renderer: report,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Smoke check timed out waiting for page load')),
        smokeTimeoutMs,
      );
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      if (!win.webContents.isLoading()) {
        finish();
      } else {
        win.webContents.once('did-finish-load', finish);
      }
    });

    // Poll until the authenticated Quest board is genuinely rendered and paired, or timeout.
    const deadline = Date.now() + smokeTimeoutMs;
    while (Date.now() < deadline) {
      report = (await win.webContents.executeJavaScript(`(() => {
        const text = document.body ? document.body.innerText : '';
        const hasPairingInput = Boolean(document.getElementById('quest-pairing-code'));
        const hasPairingPrompt = hasPairingInput || text.includes('连接本地 Quest Daemon');
        const hasErrorBanner = text.includes('无法连接 Quest Daemon');
        let storedToken = null;
        try {
          storedToken = window.sessionStorage.getItem('quest.humanToken');
        } catch {}
        const buttons = Array.from(document.querySelectorAll('button'));
        const hasNewTaskButton = buttons.some((b) => (b.textContent || '').includes('新建任务'));
        const hasBoardColumns =
          text.includes('待开始') || text.includes('进行中') || text.includes('已完成') || text.includes('全部任务');
        return {
          title: document.title,
          origin: window.location.origin,
          hashCleared: window.location.hash === '',
          hasRequire: typeof window.require !== 'undefined',
          hasProcess: typeof window.process !== 'undefined',
          hasDesktopBridge: Boolean(window.questDesktop && window.questDesktop.isDesktop === true),
          bridgePlatform: window.questDesktop ? window.questDesktop.platform : null,
          hasPairingPrompt,
          hasErrorBanner,
          hasStoredHumanToken: typeof storedToken === 'string' && storedToken.startsWith('qhs_'),
          hasAuthenticatedBoard: !hasPairingPrompt && !hasErrorBanner && hasNewTaskButton && hasBoardColumns,
          bodyLength: text.length,
        };
      })()`)) as Partial<RendererSmokeSnapshot>;

      evaluation = evaluateSmokeResult({
        daemonManaged: daemonManager?.isManaged() ?? false,
        daemonConnected: Boolean(daemonManager?.getBaseUrl()),
        dbIsolated,
        credentialsIsolated,
        renderer: report,
      });
      if (evaluation.passed) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    if (evaluation.passed) {
      const sampleWindowPixels = async () => {
        const image = await win.webContents.capturePage();
        const size = image.getSize();
        const bitmap = image.toBitmap();
        let totalPixels = 0;
        let blackPixels = 0;
        let sumLuma = 0;
        for (let i = 0; i < bitmap.length; i += 4) {
          const b = bitmap[i];
          const g = bitmap[i + 1];
          const r = bitmap[i + 2];
          totalPixels += 1;
          sumLuma += 0.299 * r + 0.587 * g + 0.114 * b;
          if (r < 8 && g < 8 && b < 8) blackPixels += 1;
        }
        return {
          width: size.width,
          height: size.height,
          blackRatio: totalPixels ? Number((blackPixels / totalPixels).toFixed(4)) : 1,
          meanLuma: totalPixels ? Number((sumLuma / totalPixels).toFixed(1)) : 0,
        };
      };

      const lightRender = !config.headless ? await sampleWindowPixels() : null;
      const themeCheck = (await win.webContents.executeJavaScript(`(async () => {
        const root = document.documentElement;
        const btn = document.querySelector('button[title="切换明暗主题"]');
        const initialTheme = root.getAttribute('data-theme');
        const lightBg = getComputedStyle(document.body).backgroundColor;
        if (!btn) {
          return { themeToggleVerified: false, initialTheme, toggledTheme: null, restoredTheme: null, lightBg, darkBg: null };
        }
        btn.click();
        await new Promise((r) => setTimeout(r, 150));
        const toggledTheme = root.getAttribute('data-theme');
        const darkBg = getComputedStyle(document.body).backgroundColor;
        return {
          initialTheme,
          toggledTheme,
          lightBg,
          darkBg,
          switchedToDark: initialTheme === 'light' && toggledTheme === 'dark' && lightBg !== darkBg,
        };
      })()`)) as Record<string, unknown>;
      const darkRender = !config.headless ? await sampleWindowPixels() : null;
      const themeRestore = (await win.webContents.executeJavaScript(`(async () => {
        const root = document.documentElement;
        const btn = document.querySelector('button[title="切换明暗主题"]');
        if (!btn) {
          return { restoredTheme: null };
        }
        btn.click();
        await new Promise((r) => setTimeout(r, 150));
        return { restoredTheme: root.getAttribute('data-theme') };
      })()`)) as Record<string, unknown>;

      const themeToggleVerified =
        themeCheck.switchedToDark === true && themeRestore.restoredTheme === 'light';
      const visibleRenderVerified = config.headless
        ? true
        : Boolean(
            lightRender &&
              darkRender &&
              lightRender.width > 0 &&
              lightRender.height > 0 &&
              lightRender.blackRatio < 0.9 &&
              darkRender.blackRatio < 0.9 &&
              lightRender.meanLuma > darkRender.meanLuma + 40,
          );
      Object.assign(report, {
        ...themeCheck,
        ...themeRestore,
        themeToggleVerified,
        visibleRenderVerified,
        lightRender,
        darkRender,
        gpuFeatureStatus: app.getGPUFeatureStatus(),
      });
      if (!themeToggleVerified) {
        evaluation = {
          passed: false,
          failureReasons: [...evaluation.failureReasons, 'theme_toggle_failed'],
        };
      }
      if (!visibleRenderVerified) {
        evaluation = {
          passed: false,
          failureReasons: [...evaluation.failureReasons, 'visible_render_black_or_unchanged'],
        };
      }

      const githubAuthBridgeCheck = (await win.webContents.executeJavaScript(`(async () => {
        if (!window.questDesktop || typeof window.questDesktop.getGitHubAuthStatus !== 'function' || typeof window.questDesktop.requestGitHubAuthorization !== 'function') {
          return { githubAuthBridgeVerified: false, reason: 'methods_missing' };
        }
        const status = await window.questDesktop.getGitHubAuthStatus();
        const statusKeys = Object.keys(status).sort().join(',');
        const connectResult = await window.questDesktop.requestGitHubAuthorization('connect');
        const connectKeys = Object.keys(connectResult).sort().join(',');
        let unknownRejected = false;
        let unknownErrorClean = false;
        try {
          await window.questDesktop.requestGitHubAuthorization('import_bot_secret_probe');
        } catch (err) {
          unknownRejected = true;
          const msg = err && typeof err.message === 'string' ? err.message : '';
          unknownErrorClean = !msg.includes('import_bot_secret_probe');
        }
        const iframe = document.createElement('iframe');
        iframe.src = window.location.origin + '/';
        document.body.appendChild(iframe);
        await new Promise((resolve) => {
          iframe.addEventListener('load', resolve, { once: true });
          setTimeout(resolve, 1500);
        });
        let subframeHasBridge = true;
        try {
          subframeHasBridge = Boolean(iframe.contentWindow && iframe.contentWindow.questDesktop);
        } catch {
          subframeHasBridge = false;
        }
        iframe.remove();
        const statusValid =
          status.state === 'unavailable' &&
          status.reason === 'service_missing' &&
          Array.isArray(status.repositories) &&
          status.repositories.length === 0 &&
          statusKeys === 'platform,reason,repositories,state';
        const connectValid =
          connectResult.status === 'unavailable' &&
          connectKeys === 'status';
        const hasBotBridge =
          typeof window.questDesktop.getGitHubBotStatus === 'function' &&
          typeof window.questDesktop.importGitHubBotBinding === 'function';
        const botStatus = hasBotBridge ? await window.questDesktop.getGitHubBotStatus() : null;
        const botStatusValid = Boolean(
          botStatus &&
          botStatus.state === 'unavailable' &&
          botStatus.reason === 'service_missing' &&
          Array.isArray(botStatus.bindings) &&
          botStatus.bindings.length === 0,
        );
        return {
          githubAuthBridgeVerified:
            statusValid &&
            connectValid &&
            botStatusValid &&
            unknownRejected &&
            unknownErrorClean &&
            !subframeHasBridge,
          statusValid,
          connectValid,
          botStatusValid,
          unknownRejected,
          unknownErrorClean,
          subframeHasBridge,
          githubAuthStatus: status,
          githubAuthConnectResult: connectResult,
          githubBotStatus: botStatus,
        };
      })()`)) as Record<string, unknown>;
      Object.assign(report, githubAuthBridgeCheck);
      if (githubAuthBridgeCheck.githubAuthBridgeVerified !== true) {
        evaluation = {
          passed: false,
          failureReasons: [...evaluation.failureReasons, 'github_auth_bridge_check_failed'],
        };
      }
    }
  } catch (err) {
    evaluation = {
      passed: false,
      failureReasons: [
        ...evaluation.failureReasons,
        `smoke_exception:${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const finalPayload = {
    passed: evaluation.passed,
    failureReasons: evaluation.failureReasons,
    mode: config.mode,
    profile: config.profile,
    daemonManaged: daemonManager?.isManaged() ?? false,
    daemonConnected: Boolean(daemonManager?.getBaseUrl()),
    dbIsolated,
    credentialsIsolated,
    renderer: report,
  };
  fs.mkdirSync(path.dirname(smokeFile), { recursive: true });
  fs.writeFileSync(smokeFile, JSON.stringify(finalPayload, null, 2), 'utf8');

  await shutdownAll();
  app.exit(evaluation.passed ? 0 : 1);
}

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    lifecycle?.handleActivateOrSecondInstance();
  });

  app.on('activate', () => {
    lifecycle?.handleActivateOrSecondInstance();
  });

  app.on('window-all-closed', () => {
    // Keep app running in background while daemon/tasks remain active (ADR 0008).
    // Explicit quit goes through `before-quit` -> `lifecycle.requestQuit()`.
  });

  app.on('before-quit', (event) => {
    if (!lifecycle || lifecycle.getIsQuitting()) {
      return;
    }
    event.preventDefault();
    void lifecycle.requestQuit();
  });

  const handleSignalShutdown = () => {
    void shutdownAll().finally(() => {
      app.exit(0);
    });
  };
  process.on('SIGINT', handleSignalShutdown);
  process.on('SIGTERM', handleSignalShutdown);

  void app
    .whenReady()
    .then(async () => {
      // Wire narrow desktop-client adapters (personal auth + Bot) from admin-provisioned
      // non-secret Linux client config (/etc/quest/broker-client.json).
      // Fail-closed: no env/cwd/renderer overrides, no private keys/broker host in main process,
      // disabled on Windows/macOS and when config is absent, rejected on untrusted config.
      const brokerServices = await createDesktopBrokerServices({
        platform: config.platform,
      });
      if (brokerServices.authService) {
        githubAuthCoordinator.setService(brokerServices.authService);
      }
      if (brokerServices.botService) {
        githubBotCoordinator.setService(brokerServices.botService);
      }
      if (brokerServices.decisionClient) {
        changeDecisionCoordinator.setClient(brokerServices.decisionClient);
        if (isFullTrackDecisionClient(brokerServices.decisionClient)) {
          changeTrackCoordinator.setClient(brokerServices.decisionClient);
        }
      }

      powerMonitor.on('lock-screen', () => {
        changeDecisionCoordinator.handleSessionInvalidated();
        void changeTrackCoordinator.handleScreenLocked();
      });

      registerNarrowIpcHandlers();

      daemonManager = new DaemonManager({
        config,
        onSessionInvalidated: (sessionId) => {
          githubAuthCoordinator.handleSessionInvalidated(sessionId);
          githubBotCoordinator.handleSessionInvalidated();
          changeDecisionCoordinator.handleSessionInvalidated();
          void changeTrackCoordinator.handleSessionInvalidated(sessionId);
        },
        onSessionRotationState: ({ state, rotationId }) => {
          if (
            uiBridge
            && mainWindow
            && !mainWindow.isDestroyed()
            && isAllowedDesktopNavigation(mainWindow.webContents.getURL(), uiBridge.baseUrl)
          ) {
            mainWindow.webContents.send('quest:session-rotation-state', { state, rotationId });
          }
        },
        onSessionRotated: ({ token, rotationId }) => {
          if (
            uiBridge
            && mainWindow
            && !mainWindow.isDestroyed()
            && isAllowedDesktopNavigation(mainWindow.webContents.getURL(), uiBridge.baseUrl)
          ) {
            mainWindow.webContents.send('quest:session-rotated', { token, rotationId });
          }
        },
      });
      const started = await daemonManager.start();

      uiBridge = await startUiBridgeServer({
        daemonBaseUrl: started.baseUrl,
        webDistDir: config.webDistDir,
        webDevUrl: config.webDevUrl,
      });

      lifecycle = new DesktopLifecycleController({
        showWindow: () => showAndFocusMainWindow(),
        hideWindow: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.hide();
          }
        },
        checkActiveTasks: () => daemonManager!.checkActiveTasks(),
        confirmQuitWithActiveTasks: (report) => confirmQuitDialog(report),
        shutdown: () => shutdownAll(),
        exitApp: () => app.exit(0),
      });

      setupTrayAndMenus();
      const win = ensureMainWindow();
      await runOptionalSmokeCheck(win);
    })
    .catch(async (err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!config.headless) {
        dialog.showErrorBox('Quest 启动失败', message);
      } else {
        console.error(`[quest-desktop] startup failed: ${message}`);
      }
      await shutdownAll();
      app.exit(1);
    });
}
