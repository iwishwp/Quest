# 在 Quest 批准并合入 PR/MR

首批已接通 Web、Daemon 与两种平台适配器。真实隔离授权和平台账号尚未接入，默认关闭。用户在 Quest 内完成 GitHub PR 或 GitLab MR 的人工批准。平台确认后，指定 Agent 自动接到合入任务。无需用户再发“已批准”，也无需为日常审批打开浏览器。

## GitHub 项目合入身份（已决定，待实现）

项目可选择「本人合入」或「指定智能体合入」。Quest 项目在本人授权和隔离服务就绪后默认使用「本人合入」。当前外部流程仍由公输合入。下文描述首批智能体合入流程，GitLab 策略另定。

- 公输以自己的 Bot 身份提交代码、推送分支并创建 PR。明鉴独立审查。用户亲自提交时沿用个人身份。按任务配置 Git 作者，不改全局设置，不改写历史。
- 批准卡片显示合入账号和目标版本。用户点击「批准并合入」后，Quest 以本人身份批准。门禁通过后，隔离服务按项目策略使用本人授权或指定智能体的安装授权执行合入。单独批准不授予代表本人合入的权限。
- 授权绑定仓库、PR、源与目标分支及完整提交、批准人、合入身份和策略。版本或身份变化、撤销批准、授权失效时停止，重新核对和授权。不得自动换账号或把用户令牌交给智能体。
- 验收时分别核对 GitHub 的 PR 作者、独立审查、批准人和实际合入人。本人模式下，Quest 项目的批准人与合入人均应为用户。指定智能体模式下，合入人应为选定 Bot。回执以平台回读为准，无法确认时不宣称成功。

## 首批用户看到的结果

- 在个人助理待审批卡片查看仓库、目标分支、变更版本、独立审查建议、影响和检查结果，可展开原始报告和变更详情。
- 明示“批准后，检查通过将由指定 Agent 自动合入”。用户点击 Approve 后，以本人身份提交平台审批。普通聊天、Agent、机器人账号不能替代用户批准。
- 区分“等待平台确认”“已批准，等待检查”“合入受阻”和“已合入”。只在平台确认合入后展示合入者、时间、提交和链接，原任务与助理同步结果。
- 不满足平台权限或需重新认证时说明原因，保留待办并提供安全认证指引。不得绕过组织规则。用户凭据和 Agent 凭据分开保管，参考[凭据托管](profile-credentials.md)。

## 第一批边界

- 人类会话显式选择原任务、该任务的执行成员和 PR/MR 链接。首批限 github.com 和 gitlab.com，仓库必须匹配项目远端。追踪、刷新、聊天和平台外审批都不能代替在 Quest 点击批准。普通 Agent 工具无权访问这些入口。旧 GitLab 个人令牌直接合入入口已停用；设置页不再索要个人 PAT，并明示新 PR/MR 审批与合入需使用隔离授权；Daemon 所有人类配置入口均拒绝写入非空 `personalPat`（返回明确安全错误，不保存、不回显、不落日志、不产生部分写入），同时保留正常 GitLab 项目与角色 Bot 配置及既有本地凭据文件的只读兼容（不删除已有凭据）。
- 点击绑定卡片修订号、源提交、目标分支与提交、审查和影响。平台确认后持久记录合入任务，由后台按指定 Profile 执行，不把合入权交给聊天模型。撤销本人审批、会话或执行授权，或者审查、版本变化时阻断。重新追踪后须重新点击。
- 受信宿主向 Daemon 注入 [changeBroker](../../apps/daemon/src/change-providers/access.ts)，按会话、项目、任务、请求、Profile 和动作核实权限。服务提供本人账号、非秘密绑定标识及限定范围的读写能力。Daemon 据此创建对应平台的适配器，绑定仓库、本人和执行者的平台 ID 及合入方式。授权变更须更换绑定标识。写入端仍需强制验证授权、审批有效性和平台门禁。无法保证隔离或核实身份时禁用。
- 明确未执行的写入由适配器抛出 `ChangeWriteRejected`，用户核对后可重新追踪。结果未知时只回读，不自动补写。若平台始终无法证明结果，保留待核实。合入响应丢失后，同一人重新认证可刷新回执。确认合入后助理与原任务同步，任务本身不自动标记完成。
- 共享协议新增可选快照字段 `changeApprovalEnabled`、`changeApprovals` 和持久事件 `assistant.change_approval_upserted`。Web、Client 与 Daemon 需协调升级。Linux 临时库自动化见 [流程测试](../../apps/daemon/src/m365-flow.test.ts)，Windows、macOS 与真实账号待验收。

## 批准前复核

- 执行者名称取任务中唯一固定的成员身份。全局改名后，旧任务保留原名，新任务使用新名。每次操作仍校验当前 Profile ID、任务成员与有效授权，固定身份缺失、重复或冲突时拒绝。
- 提交审批前重新核对本人、仓库、请求编号、目标分支、完整源与目标提交。须有通过的独立审查、非空审查报告和影响说明。仅允许检查等待中或已通过。平台可能在获得审批后才允许合入，因此只在合入前要求可合入且检查通过。
- `pending` 已带本人有效审批时，仍须在 Quest 明确授权自动合入。此时仅复核平台审批，不再提交一次。首次回读若审批已撤销，立即清除本次授权，平台外恢复审批也不能继续合入。已合入后允许平台清空审查与影响文字，仍须核实来源、合入者、时间、完整提交和回执链接。

## Provider 写入错误契约

- `approve` 和 `merge` 在写前发现授权、独立审查或平台门禁失效，且确定未写入时，抛出 [ChangeWriteRejected](../../apps/daemon/src/change-flow/contracts.ts) 实例。流程和适配器复用同一导出类，不能按错误文案、类名或状态码猜测。流程清除合入授权，显示受阻，须重新追踪和批准。
- 已发出但未取得可信结果、超时、断网和其他普通 `Error` 一律只回读。写入准备超时后，迟到的授权不能再发出请求。写前再次核对时限、持久意图、修订号、会话与授权。只有受信传输层确认未发出请求时才能报告明确拒绝。
- 本人审批确认后替换批准者、撤销授权或撤回独立审查，默认阻断。即使随后恢复，也不能靠刷新恢复已失效的授权。

## 隔离联调

- [集成测试](../../apps/daemon/src/change-providers/integration.test.ts)使用临时 SQLite、随机端口和真实 QuestClient。GitHub、GitLab 适配器使用合成平台响应和受信授权夹具。覆盖检查等待、授权期间变更、明确拒绝、超时、重启和回执防重。
- 未接入服务时，界面提示缺少隔离授权，服务端拒绝请求。禁止用个人令牌替代执行者身份。真实服务还须验证签名、身份隔离和授权的原子消费，不能仅依赖本地复核。

## 独立宿主↔Daemon 变更操作边界（Change IPC）

M3.6.8 新增受限的独立凭据宿主↔Daemon 变更操作边界（`apps/daemon/src/credential-broker/change-ipc/`），用于将真实 `createGitHubIntegratedBroker`、已有 `createChangeAccess` 与 GitHub Provider 通过独立 Unix Domain Socket（配置项 `changeSocketPath`）向 Daemon 暴露，不改变既有 `ChangeAccess` 契约。

- **协议与边界**：仅允许 `change.get_status`、`change.resolve`、`change.inspect`、`change.approve`、`change.merge` 五个纯数据方法，帧长受限并执行敏感信息净空。严禁跨 IPC 传递 JS 回调、OAuth 令牌、安装令牌、JWT、PEM 私钥或通用 HTTP 代理。
- **平台与对端隔离**：Linux 通过预置受信任的原生 `SO_PEERCRED` helper 双向校验对端 UID（默认强制 `forbidSameUid: true` 且固定校验 `brokerUid`）。Windows 与 macOS 在未具备 OS 隔离通道前默认关闭，客户端工厂返回禁用并报告 `unsupported_platform`。
- **服务端实时核验与策略分离**：客户端不得自报真人点击、本人合入授权或独立审查结论。服务端在独立宿主侧实时核验任务、会话、绑定、完整版本（`baseRef`/`baseSha`/`headSha`）、规范化审批内容（标题、独立审查通过结论、审查报告与影响说明）、实时真人与执行者身份及绑定 ID、项目合入策略与修订号、独立审查来源（Reviewer App）以及独立于 Daemon 的可信真人决定来源（`TrustedHumanDecisionAuthority`）。可信决定在 `resolve` 与写前统一校验（拒绝空 `decisionId`、未来 `decidedAtMs`、畸形或已到期时限）并立即冻结快照防在途改写；排除正常批准后变化的门禁状态（`approvedBy`/`checks`/`mergeable`），同 SHA 换标题/独审文案或替换绑定时一律阻断并零写入。`approve_only` 仅允许批准，绝不授予合入权限；`human` 模式与 `agent_profile` 模式严格按策略路由，绝不自动切换账号。
- **写入错误与防重放**：仅在明确未发包时返回 `write_rejected` 并由客户端还原为 `ChangeWriteRejected`；发包后超时、断连或未知结果一律返回 `write_uncertain` / 普通错误，触发只读回读，且由宿主侧一次性 `GrantJournal` 防止重放。
- **独立可信真人决定来源（`TrustedHumanDecisionAuthority` 与独立登记通道）**：Broker 侧通过内存且按 `brokerEpochId` 隔离的 `createBrokerTrustedHumanDecisionAuthority` 维护实时真人决定，并通过独立于 Daemon `changeSocketPath` 的专用 Unix Domain Socket（`startIsolatedChangeDecisionHost` ↔ Desktop Main `createIsolatedChangeDecisionClient`）接受登记与撤销。
  - **严格主体隔离**：登记通道强制依赖 Linux 桌面主进程 OS 会话证明与新鲜的 OS 级高风险真人核验（`isolationGate`），拒绝 Daemon、渲染层与普通进程自行登记、冒认会话或升级 `approve_only`。缺少 OS 门禁或非 Linux 平台时保持禁用（fail-closed）。
  - **Broker 侧重读绑定**：客户端仅传入目标范围、用户明确选择（`approve_only` / `approve_and_merge`）与期望快照；Broker 必须自行重读实时 PR 事实、独立审查结论、实时真人与执行者身份、固定 `bindingId` 及项目合入策略，逐项核对一致后才签发不可变冻结决定并撤销旧 `decisionId`。
  - **生命周期与防重放**：撤销、桌面锁屏/会话失效、TTL 到期或 Broker 重启（新 `brokerEpochId`）后禁止无依据重放；`approve_and_merge` 决定在批准后等待 CI（`pending -> passed`）期间于有效期内同版本可续办合入。
- **Broker 侧最小可信状态与 Linux 双 Socket 装配（`trusted-state.ts`、`linux-assembly.ts`）**：
  - **任务 PR 固定与防漂移**：首次追踪 PR 只读前，由受信桌面固定 `(projectId, taskId, repository, repositoryId, number, pinnedExecutorProfileId)` 并核对项目策略，后续漂移直接拒绝；禁止仅凭 Daemon 自报授权。
  - **项目级固定明鉴与策略失效**：按项目固定 `reviewerProfileId` 并强制与执行者分离；项目合入策略或审查者发生实质变更时，立即撤销受影响任务的旧决定与旧授权，禁止策略修订号回退。
  - **独立不透明会话关联**：Broker 维护活跃 OS 桌面主体与不透明 Quest `sessionId` 的精确映射；ID 本身无授权效力，严禁自动选首个会话、同 UID 回退或暴露令牌。
  - **批准前只读 `inspect` 边界**：已有可信项目策略与任务绑定时，允许在批准前对**仅限已固定编号的指定 PR** 执行只读 `inspect`，绝不授予写权限。
  - **显式会话关联、受保护明鉴配置与首次追踪只读准备（`change_decision.link_session` / `unlink_session` / `get_track_reviewer` / `set_track_reviewer` / `prepare_track`）**：仅暴露于 Desktop Main 独占的 `decision.sock`（严禁 Web 渲染层或 Daemon 调用）。
    - Desktop Main 独立核实非秘密 `hsess-*` 标识后经 `link_session` 调 B 线同步 `authHost.resolveVerifiedHumanSession` 建立与 OS 桌面主体及 `linux-logind:*` + `initiatorId` 的严格 1:1 关联（`hsess-*` 仅作相关标识、绝不当授权证明；初始 Device Flow `authorizedRepositories=[]` 可完成关联但不授予任何仓库权限）；`unlink_session` 必须精确传入旧 `questSessionId`，迟到请求绝不误伤新会话且已撤销 ID 永久不可复活；锁屏期间 `unlink_session` 在确认属于原桌面进程时仍允许降权撤销；解锁后仅对已通过 OS 与真人核验的原主体关联已撤销旧 ID 显式返回 `session_id_revoked`（其他未授权主体一律返回 `unauthorized`，防探测与越权轮换），由 Desktop Main 轮换签发全新 `hsess-*` 并重新 `link_session`（原会话旧决定永久失效，写操作须重新显式批准）。`change-ipc` 内通过 `createSessionMappedGitHubUserService` 将 `hsess-*` 精确桥接到 B 线实际 OS 会话与 `initiatorId`（含 `listBindingRefs` 核验与 read/approve/userMerge 回调及双方撤销联动）。
    - `get_track_reviewer` / `set_track_reviewer` 严格按 `(projectId, repository)` 对接 A 线 `protectedReviewerStore`（`0ad0c51`，初始修订号 `0`）：`get_track_reviewer` 经同步 `resolveVerifiedProjectReviewer` 核验，仅当 `ok === true` 才返回 `{ reviewerProfileId, revision }`；核验失败（如换绑返回 `ok: false` 且仍带原 `reviewerProfileId`）绝不转发可复用 ID 或内部字段，仅返回真实 `revision` 与 `requiresConfirmation: true` 及安全原因码；`set_track_reviewer` 支持可选 `expectedReviewerBinding`（`bindingId`/`appId`/`appNodeId`/`botId`/`botNodeId`/`installationId`），并在 OS 高风险弹窗**前**快照不可变绑定身份（与可选 `expectedReviewerBinding` 比对）、弹窗后及 `assertBeforeCommit` 最终 `reverifyLiveSubjectForBotWrite` 后同步零 `await` 复验不可变绑定、原会话、隔离与撤销，阻断弹窗期间同 Profile 换绑至其他 App（同 App 单纯 PEM 密钥轮换保持可复用），换人或换绑重确认均立即使旧策略与旧决定失效。
    - `prepare_track` 业务参数不接收 `sessionId`，亦不接受调用方自报 `reviewerProfileId` 或 `repositoryId`；Broker 直接调 B 线异步 `resolveVerifiedHumanBinding` 核实仓库权限与不可变 `repositoryId`（不因初始空缓存列表提前拒绝对受保护项目精确仓库的首次按需核验），并严格按 `ok === true` 消费 A 线同步 `protectedReviewerStore.resolveVerifiedProjectReviewer`（含 `pinnedBinding` 一致性）；新建或变更项目策略强制高风险 OS 真人核验（未变策略免重复弹窗）并立即使旧授权失效；最终落库前按「`postBinding` 复验 → `postReviewer` 复验 → 仓库/Bot 绑定复验 → `reverifyLiveSubjectForBotWrite` → **同步零 `await` 复验原会话、隔离、撤销、`resolveVerifiedProjectReviewer`（`ok === true`+`revision`+`pinnedBinding`）与当前活跃绑定身份** → `prepareTrackAtomic`」顺序执行，中途任何换绑、撤销或锁屏均零落库，且仅开放指定 PR 的只读 `inspect`，绝不授予写权。
  - **双 Socket 装配工厂（`createLinuxChangeHostFactory`）**：通过结构类型兼容独立宿主 `ChangeHostFactory`，在 `secretStoreDir`（0700，brokerUid 独占）内装配受保护 `FileGrantJournal` 与每进程唯一 `brokerEpochId`，同时管理 `changeSocketPath`（Daemon）与 `decisionSocketPath`（Desktop Main），具备部分启动回滚与单飞幂等关闭撤销；缺少任一真实受信来源（含实时 `isolationGuard`、`resolveVerifiedHumanSession`、`resolveVerifiedHumanBinding` 或 `protectedReviewerStore`）时 fail-closed 保持禁用。
- **当前生产前置与待决项**：独立宿主未注入真实 `githubUserService`、`appsService`、`trustedState`、`isolationGate`、`isolationGuard`、`daemonPeerEvaluator`、`resolveVerifiedHumanSession`、`resolveVerifiedHumanBinding`、`protectedReviewerStore` 或独立 `decisionSocketPath` 时对应能力保持禁用。A/B/C 线后续对接需完成：B 线在 `authHost` 暴露同进程只读 `githubUserService`、同步 `resolveVerifiedHumanSession` 与异步仓库级 `resolveVerifiedHumanBinding`；A 线提供按 `(projectId, repository)` 索引的受保护 `protectedReviewerStore`，接入 `dev/m368-host-transport` 的 `createControlledGitHubChangeTransport`，并在 `ChangeHostFactoryContext` 传入 `decisionSocketPath`、`daemonPeerEvaluator` 与实时 `isolationGuard`；C 线在 `/etc/quest/broker-client.json` 解析可选 `decisionSocketPath`，由 Desktop Main 经 `linkSession`/`unlinkSession` 精确关联注销 `hsess-*`，通过 `getTrackReviewer`/`setTrackReviewer` 管理项目明鉴，并在首次追踪前调用 `prepareTrack`。Linux 跨进程端到端验证见 [Change IPC 集成测试](../../apps/daemon/src/credential-broker/change-ipc/change-ipc.test.ts)、[决定来源端到端测试](../../apps/daemon/src/credential-broker/change-ipc/decision.test.ts)、[Linux 双 Socket 装配测试](../../apps/daemon/src/credential-broker/change-ipc/linux-assembly.test.ts) 与 [首次追踪准备测试](../../apps/daemon/src/credential-broker/change-ipc/prepare-track.test.ts)；跨 OS 用户实机隔离与 Windows/macOS 隔离通道待验收。

## 浏览器复验

Linux Chrome 双窗已验证任务追踪、助理侧栏批准、已有平台审批的单独授权、自动合入和原任务回执。等待检查时可以批准。版本失效、撤回批准、审批期间检查失败或独立审查撤回时禁止继续写入。明确拒绝后可刷新核对并重新点击，结果不明时保留待核实。断网重启后回执只出现一次，任务切换不串卡片，草稿保留。

从仓库根目录运行 `npm run build`，准备临时用户目录、本地 Playwright 和 Chrome，再运行 [双窗验收脚本](../../scripts/m365-browser.mjs)。两个参数分别是 Playwright 包目录和 Chrome 可执行文件的绝对路径。脚本使用随机回环端口，输出临时截图目录。只在隔离环境执行，禁止接入真实凭据。

```text
node --import tsx scripts/m365-browser.mjs <Playwright目录> <Chrome路径>
```

## 实现流程

1. Daemon 通过用户授权调用 [GitHub Review](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request) 或 [GitLab Approve](https://docs.gitlab.com/api/merge_request_approvals/#approve-merge-request)，绑定当前提交。回读有效批准者和当前版本后，持久化事件并唤醒合入执行器。仅点击按钮不能触发合入。
2. 本地桌面先用 API 回读和待处理项定期核对，覆盖断网、重启和平台外审批。后续可接入已验证的 Webhook。同一仓库、请求和版本的重复通知合并处理，不把私有凭据交给模型。
3. 合入前复查批准仍有效、目标未变、独立审查及平台规则满足。授权 Agent 使用自己的身份，带预期源提交调用合入 API。新推送使旧意图失效，需重新审查与批准。响应不明时先核对平台结果，再决定是否重试。

## 验收

- 在 GitHub 和 GitLab 各验证一次。用户只在 Quest 点一次批准，平台记录本人审批，指定 Agent 合入一次并留下回执。重复通知或重启不会重复执行。
- 批准后、合入前新增提交、撤回批准或门禁失败时禁止合入。旧批准无法放行新版本。
- 点击后网络中断时显示待核实。重连后从平台恢复事实，既不漏掉已生效的审批，也不重复提交。
