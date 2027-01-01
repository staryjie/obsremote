import { Notice, Platform, Plugin, TFile } from 'obsidian';
import { CrdtCoordinator } from './crdt/coordinator';
import { CrdtEditorBinding } from './crdt/editorBinding';
import { BlobCache } from './sync/blobCache';
import { deriveSubkeys, wipeBytes, type VaultSubkeys } from './crypto/keys';
import { HubClient } from './remote/api';
import { obsidianBinaryTransport, obsidianTransport } from './remote/obsidianTransport';
import { HubEventSocket, type WsState } from './remote/wsClient';
import { connectVault } from './session';
import { DEFAULT_SETTINGS, ObsremoteSettingTab, type ObsremoteSettings } from './settings';
import { connectionState, type ConnectionState } from './status';
import { allExcludes, isExcluded } from './sync/exclude';
import { SyncEngine } from './sync/engine';
import { decodeUtf8 } from './sync/merge';
import { describeSyncReport, syncNoticeDuration } from './sync/report';
import { SyncScheduler, type SchedulerState } from './sync/scheduler';
import { deviceShortNameOf, loadState, saveState } from './sync/state';
import { createObsidianVaultIo } from './sync/vaultIo';
import { confirmAction } from './ui/confirmModal';
import { DeletedFilesModal } from './ui/deletedFilesModal';
import { HistoryModal } from './ui/historyModal';
import { promptPassphrase } from './ui/passphraseModal';
import { normalizePairingCode } from './util/pairingCode';
import { normalizeServerUrl } from './util/url';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default class ObsremotePlugin extends Plugin {
  settings: ObsremoteSettings = { ...DEFAULT_SETTINGS };
  private statusBarEl: HTMLElement | null = null;
  private settingTab: ObsremoteSettingTab | null = null;
  private vdk: Uint8Array | null = null;
  private subkeys: VaultSubkeys | null = null;
  private busy = false;
  private lastError: string | null = null;
  private socket: HubEventSocket | null = null;
  private scheduler: SyncScheduler | null = null;
  private wsState: WsState = 'idle';
  /** 当前 vault 的 WS 在线设备数（含本机） */
  private presenceCount = 0;
  private schedulerState: SchedulerState = 'idle';
  private lastSyncAt: number | null = null;
  private syncError: string | null = null;
  private manualSyncNotice = false;
  private crdt: CrdtCoordinator | null = null;
  private editorBinding: CrdtEditorBinding | null = null;
  private blobCacheInstance: BlobCache | null = null;
  private blobCacheKey = '';
  private crdtRefreshInFlight = false;
  private statusReportTimer: ReturnType<typeof setInterval> | null = null;
  private reportingStatus = false;
  /** 应用进入后台的时刻；回到前台时据此判断是否需要强制重连。 */
  private hiddenAt: number | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass('obsremote-status');
    this.registerDomEvent(this.statusBarEl, 'click', () => {
      void this.onStatusClick();
    });
    this.updateStatus();

    // 移动端（iOS）应用挂起后事件通道/定时器都会失效：回到前台或网络恢复时主动重连
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.hiddenAt = Date.now();
        return;
      }
      const awayMs = this.hiddenAt === null ? 0 : Date.now() - this.hiddenAt;
      this.hiddenAt = null;
      this.onAppResumed(awayMs);
    });
    this.registerDomEvent(window, 'online', () => {
      this.onAppResumed(0);
    });

    this.settingTab = new ObsremoteSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    // 协同编辑：全局编辑器绑定（打开协同文件时把 yCollab 装进编辑器）
    this.editorBinding = new CrdtEditorBinding({
      editorTarget: async (path) => (this.crdt ? this.crdt.editorTarget(path) : null),
      onBoundChange: (_path, bound, fileId) => {
        // 绑定路径集合由 binding 自己维护；协调器通过 isEditorBound 回调读取
        if (fileId) this.crdt?.setEditorPresence(fileId, bound);
      },
      onBindingError: (path, message) => {
        console.warn('[obsremote] 协同编辑器绑定不可用，已降级为文件同步', path, message);
        new Notice('obsremote: 编辑器协同绑定不可用，已降级为文件同步', 8000);
      },
    });
    this.editorBinding.register(this);
    if (this.editorBinding.disabledReason) {
      new Notice(`obsremote: ${this.editorBinding.disabledReason}`, 8000);
    }

    this.addRibbonIcon('refresh-cw', 'obsremote: 立即同步', () => {
      void this.syncNow();
    });

    this.addCommand({
      id: 'sync-now',
      name: '立即同步',
      callback: () => {
        void this.syncNow();
      },
    });

    this.addCommand({
      id: 'connect-and-unlock',
      name: '连接并解锁',
      callback: () => {
        void this.connectAndUnlock();
      },
    });

    this.addCommand({
      id: 'lock',
      name: '锁定',
      callback: () => {
        void this.lock();
      },
    });

    this.addCommand({
      id: 'open-file-history',
      name: '查看当前文件历史',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) this.openFileHistory(file.path);
        return true;
      },
    });

    this.addCommand({
      id: 'open-deleted-files',
      name: '查看已删除文件',
      callback: () => {
        this.openDeletedFiles();
      },
    });

    this.addCommand({
      id: 'toggle-current-file-crdt',
      name: '切换当前笔记协同',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !file.path.endsWith('.md')) return false;
        if (!checking) void this.toggleCrdtForFile(file.path);
        return true;
      },
    });

    this.addCommand({
      id: 'reset-current-file-crdt',
      name: '从最新快照重置当前笔记协同',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !file.path.endsWith('.md')) return false;
        if (!checking) void this.resetCrdtFromSnapshot(file.path);
        return true;
      },
    });

    this.addCommand({
      id: 'snapshot-current-file-crdt',
      name: '生成当前笔记协同快照',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !file.path.endsWith('.md')) return false;
        if (!checking) void this.snapshotCrdtForPath(file.path);
        return true;
      },
    });

    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.workspace.on('file-menu', (menu, file) => {
          if (!(file instanceof TFile)) return;
          menu.addItem((item) =>
            item
              .setTitle('查看版本历史')
              .setIcon('history')
              .onClick(() => this.openFileHistory(file.path)),
          );
        }),
      );
      this.registerEvent(
        this.app.vault.on('create', (file) => {
          this.onVaultLocalChange(false, file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on('modify', (file) => {
          this.onVaultLocalChange(false, file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on('delete', (file) => {
          this.onVaultLocalChange(true, file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on('rename', (file) => {
          this.onVaultLocalChange(true, file.path);
        }),
      );
    });
  }

  onunload(): void {
    this.stopAutoSync();
    this.disposeCrdt();
    this.dropKeysSync();
  }

  isUnlocked(): boolean {
    return this.vdk !== null;
  }

  isBusy(): boolean {
    return this.busy;
  }

  isSyncing(): boolean {
    return this.schedulerState === 'syncing' || this.schedulerState === 'pending';
  }

  /** 当前参与协同的本地文件数（设置页展示）。 */
  crdtFileCount(): number {
    return this.crdt?.crdtFileCount() ?? 0;
  }

  /** 当前 vault 的在线设备数（含本机；设置页状态展示）。 */
  onlineDeviceCount(): number {
    return this.presenceCount;
  }

  /** 单文件加入/移出协同：把路径移出/写入 crdtExcludePatterns。 */
  async toggleCrdtForFile(path: string): Promise<void> {
    const patterns = [...this.settings.crdtExcludePatterns];
    const index = patterns.indexOf(path);
    if (index >= 0) patterns.splice(index, 1);
    else patterns.push(path);
    this.settings.crdtExcludePatterns = patterns;
    await this.saveSettings();
    this.applyCrdtSettings();
    new Notice(index >= 0 ? 'obsremote: 已加入协同' : 'obsremote: 已移出协同');
  }

  /** 手动恢复协同文档：丢弃本地状态，用 Hub 最新快照重建（update 乱序/损坏时用）。 */
  async resetCrdtFromSnapshot(path: string): Promise<void> {
    const coordinator = this.crdt;
    if (!coordinator || !this.settings.crdtEnabled || !this.isUnlocked()) {
      new Notice('obsremote: 协同编辑未开启或插件未解锁', 6000);
      return;
    }
    const fileId = await coordinator.fileIdForPath(path);
    if (!fileId || !coordinator.isCrdtFile(fileId)) {
      new Notice('obsremote: 当前笔记未参与协同，无法重置', 6000);
      return;
    }
    const confirmed = await confirmAction(this.app, {
      title: '从最新快照重置协同？',
      body: '将丢弃本地尚未上传的协同更新，并用 Hub 上的最新快照重建这篇笔记的协同文档。通常只在更新乱序或损坏导致无法收敛时使用。',
      cta: '重置',
      danger: true,
    });
    if (!confirmed) return;
    try {
      await coordinator.resetFromSnapshot(fileId);
      this.editorBinding?.refreshAll();
    } catch (error) {
      this.lastError = describeError(error);
      new Notice(`obsremote: 重置协作文档失败：${this.lastError}`, 8000);
      this.updateStatus();
    }
  }

  /** 为当前协同笔记立即生成一份 Hub 协同快照（减少恢复到旧快照后的追赶量）。 */
  async snapshotCrdtForPath(path: string): Promise<void> {
    const coordinator = this.crdt;
    if (!coordinator || !this.settings.crdtEnabled || !this.isUnlocked()) {
      new Notice('obsremote: 协同编辑未开启或插件未解锁', 6000);
      return;
    }
    try {
      const fileId = await coordinator.fileIdForPath(path);
      if (!fileId) {
        new Notice('obsremote: 当前笔记未参与协同，无法生成快照', 6000);
        return;
      }
      const ok = await coordinator.snapshotNow(fileId);
      new Notice(
        ok ? 'obsremote: 已生成协同快照' : 'obsremote: 当前笔记未参与协同，无法生成快照',
        6000,
      );
    } catch (error) {
      this.lastError = describeError(error);
      new Notice(`obsremote: 生成协同快照失败：${this.lastError}`, 8000);
      this.updateStatus();
    }
  }

  /** 协同开关/排除规则变化后：更新协调器、重评编辑器绑定，必要时拉取。 */
  applyCrdtSettings(): void {
    const coordinator = this.crdt;
    this.editorBinding?.refreshAll();
    if (!coordinator) {
      this.refreshSettings();
      return;
    }
    coordinator.setEnabled(this.settings.crdtEnabled);
    coordinator.setExcludes(this.settings.crdtExcludePatterns);
    if (this.settings.crdtEnabled && this.isUnlocked()) {
      void coordinator
        .pullAll()
        .then(() => this.editorBinding?.refreshAll())
        .catch((error) => {
          this.lastError = describeError(error);
          new Notice(`obsremote: 协同同步失败：${this.lastError}`, 8000);
          this.updateStatus();
        });
    }
    this.updateStatus();
    this.refreshSettings();
  }

  /** 切换 vault 级协同开关：先写 Hub，成功后再在本机生效（所有设备共享同一个值）。 */
  async changeVaultCrdtEnabled(enabled: boolean): Promise<void> {
    if (!this.isUnlocked() || !this.settings.deviceToken || !this.settings.vaultId) {
      new Notice('obsremote: 请先解锁 vault 再切换协同编辑', 6000);
      this.refreshSettings();
      return;
    }
    try {
      const saved = await this.hubClient().putVaultSettings(this.settings.vaultId, {
        crdtEnabled: enabled,
      });
      this.settings.crdtEnabled = saved.crdtEnabled;
      await this.saveSettings();
      this.applyCrdtSettings();
    } catch (error) {
      this.lastError = describeError(error);
      new Notice(`obsremote: 协同设置写入 Hub 失败：${this.lastError}`, 8000);
      this.updateStatus();
      this.refreshSettings();
    }
  }

  /** 从 Hub 读取 vault 级协同开关并应用（解锁后与每次同步后调用，读取失败静默等下次）。 */
  async refreshVaultCrdtSetting(): Promise<void> {
    if (!this.isUnlocked() || !this.settings.deviceToken || !this.settings.vaultId) return;
    if (this.crdtRefreshInFlight) return;
    this.crdtRefreshInFlight = true;
    try {
      const remote = await this.hubClient().getVaultSettings(this.settings.vaultId);
      if (remote.crdtEnabled !== this.settings.crdtEnabled) {
        this.settings.crdtEnabled = remote.crdtEnabled;
        await this.saveSettings();
        this.applyCrdtSettings();
      }
    } catch {
      // 读不到设置时保持本机值：下次同步/解锁再试
    } finally {
      this.crdtRefreshInFlight = false;
    }
  }

  getConnectionState(): ConnectionState {
    return connectionState({
      unlocked: this.vdk !== null,
      paired: Boolean(this.settings.deviceToken),
      hubUrl: this.settings.hubUrl,
      vaultId: this.settings.vaultId,
      deviceId: this.settings.deviceId,
      busy: this.busy,
      schedulerState: this.schedulerState,
      wsState: this.wsState,
      syncError: this.syncError,
      lastSyncAt: this.lastSyncAt,
      nowMs: Date.now(),
      error: this.lastError,
    });
  }

  /** 连接并解锁：校验 Hub 地址 → 弹口令框 → 配对/解封 → 保存设置。 */
  async connectAndUnlock(): Promise<void> {
    if (this.busy) return;

    const hubUrl = normalizeServerUrl(this.settings.hubUrl);
    if (!hubUrl) {
      this.lastError = 'Hub 地址不合法';
      new Notice('obsremote: 请先在设置里填写合法的 Hub 地址');
      this.updateStatus();
      this.refreshSettings();
      return;
    }
    if (!this.settings.deviceToken && !normalizePairingCode(this.settings.pairingCode)) {
      new Notice('obsremote: 请先在设置里填写配对码');
      return;
    }

    // 本机还没有密钥包裹时，口令会直接决定 vault 的数据密钥，必须输入两次确认。
    const requireConfirm = !this.settings.keyBundle;
    const passphrase = await promptPassphrase(this.app, { confirm: requireConfirm });
    if (passphrase === null) return;

    this.busy = true;
    this.lastError = null;
    this.updateStatus();
    this.refreshSettings();

    try {
      const result = await connectVault({
        hubUrl,
        pairingCode: normalizePairingCode(this.settings.pairingCode),
        passphrase,
        vaultId: this.settings.vaultId,
        deviceId: this.settings.deviceId,
        deviceToken: this.settings.deviceToken,
        transport: obsidianTransport,
      });
      this.settings.vaultId = result.vaultId;
      this.settings.deviceId = result.deviceId;
      this.settings.deviceToken = result.deviceToken;
      this.settings.keyBundle = result.keyBundle;
      this.settings.pairingCode = '';
      await this.saveSettings();
      await this.adoptVdk(result.vdk);
      new Notice(
        result.created ? 'obsremote: 已创建 vault 数据密钥并解锁' : 'obsremote: 已解锁',
      );
    } catch (e) {
      this.lastError = describeError(e);
      new Notice(`obsremote: 连接失败：${this.lastError}`, 8000);
    } finally {
      this.busy = false;
      this.updateStatus();
      this.refreshSettings();
    }
  }

  /** 锁定：擦除内存中的 VDK 与子密钥。 */
  async lock(): Promise<void> {
    if (!this.vdk) return;
    this.stopAutoSync();
    this.disposeCrdt();
    await wipeBytes(this.vdk);
    this.vdk = null;
    this.dropSubkeys();
    this.lastError = null;
    this.updateStatus();
    this.refreshSettings();
    new Notice('obsremote: 已锁定');
  }

  /** 解除本机配对：清除设备令牌与密钥包裹，Hub 上的 vault 与设备记录不受影响。 */
  async unpair(): Promise<void> {
    if (this.busy) return;
    const ok = await confirmAction(this.app, {
      title: '解除本机配对？',
      body: '将清除本机保存的设备令牌、vault_id 与密钥包裹，之后需要用新的配对码重新连接。Hub 上的 vault 与设备记录不受影响（可用管理命令清理）。',
      cta: '解除配对',
      danger: true,
    });
    if (!ok) return;

    this.stopAutoSync();
    this.disposeCrdt();
    if (this.blobCacheInstance) {
      await this.blobCacheInstance.clear();
      this.blobCacheInstance = null;
    }
    this.dropKeysSync();
    this.settings.vaultId = '';
    this.settings.pairingCode = '';
    this.settings.deviceId = '';
    this.settings.deviceToken = '';
    this.settings.keyBundle = null;
    this.lastError = null;
    await this.saveSettings();
    this.updateStatus();
    this.refreshSettings();
    new Notice('obsremote: 已清除本机配对信息');
  }

  /** 打开某个文件的版本历史（需要已解锁且该文件已在远端有修订）。 */
  openFileHistory(path: string): void {
    if (!this.vdk || !this.subkeys) {
      new Notice('obsremote: 请先解锁 vault');
      return;
    }
    void (async () => {
      try {
        const engine = this.buildEngine();
        const fileId = await engine.findFileByPath(path);
        if (!fileId) {
          new Notice('obsremote: 该文件尚未同步到远端，暂无历史');
          return;
        }
        this.openHistoryModal(fileId, path, path);
      } catch (e) {
        new Notice(`obsremote: 读取历史失败：${describeError(e)}`, 8000);
      }
    })();
  }

  private openHistoryModal(fileId: string, title: string, currentPath?: string): void {
    const engine = this.buildEngine();
    new HistoryModal(this.app, {
      fileId,
      title,
      engine,
      currentPath,
      onRestored: () => void this.syncNow(),
    }).open();
  }

  /** 打开已删除文件列表，可进入历史面板恢复最后一个版本。 */
  openDeletedFiles(): void {
    if (!this.vdk || !this.subkeys) {
      new Notice('obsremote: 请先解锁 vault');
      return;
    }
    const engine = this.buildEngine();
    new DeletedFilesModal(this.app, {
      engine,
      onOpenHistory: (fileId, title) => this.openHistoryModal(fileId, title, undefined),
    }).open();
  }

  /** 手动同步：自动同步开启时走调度器（单飞），关闭时按 M2 的方式跑一轮。 */
  async syncNow(): Promise<void> {
    if (!this.vdk || !this.subkeys) {
      new Notice('obsremote: 请先解锁 vault');
      await this.connectAndUnlock();
      return;
    }
    if (this.busy || this.isSyncing()) return;
    const hubUrl = normalizeServerUrl(this.settings.hubUrl);
    if (!hubUrl) {
      new Notice('obsremote: 请先在设置里填写合法的 Hub 地址');
      return;
    }
    if (!this.settings.deviceToken || !this.settings.vaultId) {
      new Notice('obsremote: 请先完成配对并解锁');
      return;
    }

    if (this.scheduler) {
      this.manualSyncNotice = true;
      try {
        await this.scheduler.flushNow();
      } finally {
        this.manualSyncNotice = false;
      }
      if (this.schedulerState === 'error') {
        new Notice(`obsremote: 同步失败：${this.syncError ?? '未知原因'}`, 8000);
      }
      return;
    }

    this.schedulerState = 'syncing';
    this.syncError = null;
    this.updateStatus();
    this.refreshSettings();
    try {
      const report = await this.buildEngine().syncOnce();
      this.lastSyncAt = Date.now();
      new Notice(describeSyncReport(report), syncNoticeDuration(report));
    } catch (e) {
      this.syncError = describeError(e);
      new Notice(`obsremote: 同步失败：${this.syncError}`, 8000);
    } finally {
      this.schedulerState = 'idle';
      this.updateStatus();
      this.refreshSettings();
    }
  }

  /** 自动同步开关或周期对账设置变化后调用：解锁状态下重建连接与调度器。 */
  applyAutoSyncSettings(): void {
    if (!this.isUnlocked()) return;
    this.startAutoSync();
  }

  private hubClient(): HubClient {
    const hubUrl = normalizeServerUrl(this.settings.hubUrl) ?? this.settings.hubUrl;
    return new HubClient(
      hubUrl,
      obsidianTransport,
      this.settings.deviceToken,
      obsidianBinaryTransport,
    );
  }

  /** 当前 vault 的本地密文缓存（按 vaultId 惰性创建）。 */
  private blobCache(): BlobCache {
    const vaultDir = this.manifest.dir ?? '.obsidian/plugins/obsremote';
    const key = `${vaultDir}\u0000${this.settings.vaultId}`;
    if (!this.blobCacheInstance || this.blobCacheKey !== key) {
      this.blobCacheKey = key;
      this.blobCacheInstance = new BlobCache(this.app.vault.adapter, vaultDir, this.settings.vaultId);
    }
    return this.blobCacheInstance;
  }

  private buildEngine(): SyncEngine {
    if (!this.subkeys) throw new Error('vault 尚未解锁');
    const api = this.hubClient();
    return new SyncEngine({
      api,
      vaultIo: createObsidianVaultIo(this.app),
      vaultId: this.settings.vaultId,
      deviceId: this.settings.deviceId,
      deviceShortName: deviceShortNameOf(this.settings.deviceName, this.settings.deviceId),
      vaultDir: this.manifest.dir ?? '.obsidian/plugins/obsremote',
      subkeys: this.subkeys,
      excludes: allExcludes(this.settings.excludePatterns),
      blobCache: this.blobCache(),
      crdt: this.crdt
        ? {
            isCrdtFile: (fileId) => this.crdt?.isCrdtFile(fileId) ?? false,
            onFileDeleted: (fileId) => this.crdt?.onFileDeleted(fileId),
            onRemoteRenamed: (fileId, oldPath, newPath) =>
              this.crdt?.onVaultRename(fileId, oldPath, newPath),
            onLocalFileChanged: (fileId, path, bytes) => {
              const text = decodeUtf8(bytes);
              if (text !== null) void this.crdt?.onLocalFileTextChange(fileId, path, text);
            },
            onRestoreHistory: (fileId, text) => this.crdt?.onRestoreHistory(fileId, text),
          }
        : undefined,
    });
  }

  /** 解锁后建立事件通道与同步调度器；自动同步关闭或未配对时不启动。 */
  private startAutoSync(): void {
    this.stopAutoSync();
    if (!this.vdk || !this.subkeys) return;
    if (!this.settings.autoSyncEnabled) return;
    const hubUrl = normalizeServerUrl(this.settings.hubUrl);
    if (!hubUrl || !this.settings.deviceToken || !this.settings.vaultId) return;

    const vaultDir = this.manifest.dir ?? '.obsidian/plugins/obsremote';
    const vaultId = this.settings.vaultId;
    this.manualSyncNotice = false;
    this.syncError = null;

    this.socket = new HubEventSocket({
      hubUrl,
      vaultId,
      token: this.settings.deviceToken,
      transport: obsidianTransport,
      handlers: {
        onHello: (seq, resyncRequired, devices) => {
          this.handlePresence(devices ?? []);
          void this.handleHello(seq, resyncRequired, vaultDir, vaultId);
        },
        onAwareness: (fileId, _deviceId, payload) => {
          void this.crdt?.handleAwarenessFrame(fileId, payload);
        },
        onPresence: (devices) => {
          this.handlePresence(devices);
        },
        onEvent: (ev) => {
          if (ev.kind === 'doc_update' && ev.fileId) {
            if (!this.settings.crdtEnabled) void this.refreshVaultCrdtSetting();
            void this.crdt?.onDocEvent(ev.fileId);
            return;
          }
          // revision 事件带 fileId：调度器只对账这个文件（增量）；缺 fileId 时退回全量。
          this.scheduler?.notifyRemote(ev.seq, false, ev.fileId ? [ev.fileId] : null);
        },
        onStateChange: (state, _retryInMs, error) => {
          this.wsState = state;
          if (state !== 'connected' && this.presenceCount !== 0) {
            this.presenceCount = 0;
          }
          if (state === 'connected') {
            // 事件通道重连成功说明 Hub 可达：清掉之前残留的“连接失败”错误状态
            this.lastError = null;
          } else if (error && state === 'idle') {
            // 鉴权失败等不会自动重试的错误才写入持久错误并提示
            this.lastError = error;
            new Notice(`obsremote: ${error}`, 8000);
          } else if (error) {
            // 重连期间的瞬时错误交给指数退避重试，不弹提示、不写“连接失败”
            console.warn('[obsremote] 事件通道重连中：', error);
          }
          if (state === 'connected') void this.reportDeviceStatus();
          this.updateStatus();
          this.refreshSettings();
        },
      },
    });

    this.scheduler = new SyncScheduler({
      engine: this.buildEngine(),
      debounceMs: this.settings.debounceMs,
      remoteDebounceMs: 500,
      reconcileMs: this.settings.reconcileSeconds * 1000,
      saveCursor: async (seq) => {
        const adapter = this.app.vault.adapter;
        const state = await loadState(adapter, vaultDir, vaultId);
        if (!state || seq <= state.cursor) return;
        state.cursor = seq;
        await saveState(adapter, vaultDir, vaultId, state);
      },
      onReport: (report) => {
        this.lastSyncAt = Date.now();
        this.syncError = null;
        void this.refreshVaultCrdtSetting();
        if (this.crdt && this.settings.crdtEnabled) {
          void this.crdt
            .pullAll()
            .then(() => {
              this.editorBinding?.refreshAll();
              void this.reportDeviceStatus();
            })
            .catch((error) => {
              this.lastError = describeError(error);
            });
        }
        this.updateStatus();
        this.refreshSettings();
        void this.reportDeviceStatus();
        if (this.manualSyncNotice) {
          new Notice(describeSyncReport(report), syncNoticeDuration(report));
        }
      },
      onState: (state, error) => {
        this.schedulerState = state;
        this.syncError = state === 'error' ? (error ?? '未知原因') : null;
        this.updateStatus();
        this.refreshSettings();
      },
    });

    this.socket.start();
    this.scheduler.start();
    this.startStatusReports();
  }

  private stopAutoSync(): void {
    this.stopStatusReports();
    if (this.socket) {
      this.socket.stop();
      this.socket = null;
    }
    if (this.scheduler) {
      this.scheduler.stop();
      this.scheduler = null;
    }
    this.wsState = 'idle';
    this.presenceCount = 0;
    this.schedulerState = 'idle';
  }

  /** 启动周期性状态上报（解锁并启用自动同步时）。 */
  private startStatusReports(): void {
    if (this.statusReportTimer) return;
    void this.reportDeviceStatus();
    this.statusReportTimer = setInterval(() => {
      void this.reportDeviceStatus();
    }, 30_000);
  }

  private stopStatusReports(): void {
    if (!this.statusReportTimer) return;
    clearInterval(this.statusReportTimer);
    this.statusReportTimer = null;
  }

  /** 上报本设备的同步状态：设备名、游标、待上传数、最近同步时间、最近错误、平台与版本。不上报路径或文件名。 */
  async reportDeviceStatus(): Promise<void> {
    if (this.reportingStatus) return;
    if (!this.vdk || !this.settings.deviceToken || !this.settings.vaultId) return;
    const hubUrl = normalizeServerUrl(this.settings.hubUrl);
    if (!hubUrl) return;
    this.reportingStatus = true;
    try {
      const vaultDir = this.manifest.dir ?? '.obsidian/plugins/obsremote';
      let cursor = 0;
      try {
        cursor = (await loadState(this.app.vault.adapter, vaultDir, this.settings.vaultId))?.cursor ?? 0;
      } catch {
        // 状态文件损坏时同步本身会报错，这里按 0 上报即可
      }
      await this.hubClient().reportDeviceStatus({
        name: this.settings.deviceName,
        cursorSeq: cursor,
        pendingUploads: this.crdt?.pendingUploadCount() ?? 0,
        lastSyncAt: this.lastSyncAt ?? undefined,
        lastError: this.syncError ?? this.lastError ?? '',
        platform: Platform.isMobile ? 'mobile' : 'desktop',
        appVersion: this.manifest.version,
      });
    } catch (error) {
      console.warn('[obsremote] 状态上报失败', error);
    } finally {
      this.reportingStatus = false;
    }
  }

  /** hello 帧：游标落后或服务端要求重同步时立即对账。 */
  private async handleHello(
    seq: number,
    resyncRequired: boolean,
    vaultDir: string,
    vaultId: string,
  ): Promise<void> {
    let cursor = 0;
    try {
      const state = await loadState(this.app.vault.adapter, vaultDir, vaultId);
      cursor = state?.cursor ?? 0;
    } catch {
      // 状态文件损坏时由引擎报错，这里直接触发对账
      this.scheduler?.notifyRemote(seq, true);
      return;
    }
    if (resyncRequired || seq > cursor) {
      this.scheduler?.notifyRemote(seq, true);
    }
    // 重连/hello 后把本地光标状态重发给其他设备
    this.crdt?.resendAwareness();
    void this.reportDeviceStatus();
  }

  /** 在线设备列表变化：其他设备可能刚上线，重发本机 awareness。 */
  private handlePresence(devices: string[]): void {
    this.presenceCount = devices.length;
    this.crdt?.resendAwareness();
    this.refreshSettings();
  }

  /** 回到前台或网络恢复：立刻重建事件通道（触发 hello → 游标落后即对账），并刷新状态。 */
  private onAppResumed(awayMs: number): void {
    if (!this.isUnlocked() || !this.settings.autoSyncEnabled) return;
    if (this.socket) {
      // 短暂切窗且连接正常时不打断；挂起超过 3 秒或连接已断开时强制重连
      if (this.wsState !== 'connected' || awayMs >= 3000) this.socket.reconnectNow();
    } else {
      this.startAutoSync();
    }
    this.editorBinding?.refreshAll();
    this.crdt?.resendAwareness();
    void this.reportDeviceStatus();
    this.updateStatus();
    this.refreshSettings();
  }

  private onVaultLocalChange(immediate: boolean, path?: string): void {
    if (!this.scheduler) return;
    if (path && isExcluded(path, allExcludes(this.settings.excludePatterns))) return;
    this.scheduler.notifyLocal(immediate);
  }

  private async onStatusClick(): Promise<void> {
    if (this.busy || this.isSyncing()) return;
    if (!this.isUnlocked()) {
      await this.connectAndUnlock();
      return;
    }
    this.openSettings();
  }

  private openSettings(): void {
    const setting = (this.app as unknown as { setting?: { openTabById?: (id: string) => void } }).setting;
    if (setting?.openTabById) {
      setting.openTabById(this.manifest.id);
      return;
    }
    new Notice(`obsremote: ${this.getConnectionState().detail}`);
  }

  private async adoptVdk(vdk: Uint8Array): Promise<void> {
    if (this.vdk) await wipeBytes(this.vdk);
    this.dropSubkeys();
    this.vdk = vdk;
    this.subkeys = await deriveSubkeys(vdk);
    this.lastError = null;
    this.disposeCrdt();
    this.crdt = this.createCrdtCoordinator();
    this.crdt.setEnabled(this.settings.crdtEnabled);
    this.crdt.setExcludes(this.settings.crdtExcludePatterns);
    this.startAutoSync();
    void this.refreshVaultCrdtSetting();
    this.editorBinding?.refreshAll();
    this.updateStatus();
    this.refreshSettings();
  }

  /** 构建协同协调器（与 SyncEngine 共享 Hub 客户端参数，但独立的 api/vaultIo 实例）。 */
  private createCrdtCoordinator(): CrdtCoordinator {
    if (!this.subkeys) throw new Error('vault 尚未解锁');
    const api = this.hubClient();
    return new CrdtCoordinator({
      api,
      vaultIo: createObsidianVaultIo(this.app),
      vaultId: this.settings.vaultId,
      deviceId: this.settings.deviceId,
      deviceShortName: deviceShortNameOf(this.settings.deviceName, this.settings.deviceId),
      vaultDir: this.manifest.dir ?? '.obsidian/plugins/obsremote',
      subkeys: this.subkeys,
      engine: {
        trackedFiles: () => this.buildEngine().trackedFiles(),
        materialize: (input) => this.buildEngine().materialize(input),
      },
      settings: () => ({
        enabled: this.settings.crdtEnabled,
        excludes: allExcludes(this.settings.excludePatterns),
        crdtExcludes: this.settings.crdtExcludePatterns,
      }),
      isEditorBound: (path) => this.editorBinding?.isBound(path) ?? false,
      blobCache: this.blobCache(),
      sendAwareness: (fileId, payload) => {
        this.socket?.sendAwareness(fileId, payload);
      },
      notify: (message) => {
        this.lastError = message;
        new Notice(`obsremote: ${message}`, 8000);
        this.updateStatus();
      },
    });
  }

  private disposeCrdt(): void {
    this.crdt?.dispose();
    this.crdt = null;
    this.editorBinding?.refreshAll();
  }

  /** 编辑器绑定不可用时的降级说明（设置页展示）；正常时返回 null。 */
  editorBindingProblem(): string | null {
    return this.editorBinding?.disabledReason ?? null;
  }

  private dropSubkeys(): void {
    if (!this.subkeys) return;
    for (const key of Object.values(this.subkeys)) key.fill(0);
    this.subkeys = null;
  }

  private dropKeysSync(): void {
    if (this.vdk) {
      this.vdk.fill(0);
      this.vdk = null;
    }
    this.dropSubkeys();
  }

  /** 设置面板打开时重新渲染，刷新状态与按钮可用性。 */
  private refreshSettings(): void {
    const tab = this.settingTab;
    if (tab && tab.containerEl?.isConnected) tab.display();
  }

  private updateStatus(): void {
    if (!this.statusBarEl) return;
    const state = this.getConnectionState();
    this.statusBarEl.setText(state.text);
    this.statusBarEl.setAttribute('aria-label', state.tooltip);
    this.statusBarEl.dataset.tone = state.tone;
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<ObsremoteSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
