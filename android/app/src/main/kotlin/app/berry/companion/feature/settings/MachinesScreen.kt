package app.berry.companion.feature.settings

import androidx.annotation.StringRes
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.TextButton
import app.berry.companion.ui.components.Text
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.text.font.FontFamily
import app.berry.companion.ui.components.BerrySwitch
import app.berry.protocol.wire.AttendedUpgradeNotice
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.berry.companion.R
import app.berry.companion.ui.components.BerryButton
import app.berry.companion.ui.components.BerryButtonSize
import app.berry.companion.ui.components.BerryButtonVariant
import app.berry.companion.ui.components.BerryAlertDialog
import app.berry.companion.ui.components.BerryDialogDismissButton
import app.berry.companion.ui.components.BerryTextField
import app.berry.companion.ui.components.BerryTextFieldSize
import app.berry.companion.ui.theme.BerryPalette
import app.berry.companion.ui.theme.berry
import app.berry.companion.ui.theme.berryTokens
import app.berry.companion.feature.sessions.MachineHealthUi
import app.berry.companion.feature.sessions.machineHealthInline
import app.berry.companion.feature.agentupgrade.AgentUpgradeNote
import app.berry.companion.feature.agentupgrade.AgentUpgradeView
import app.berry.companion.feature.agentupgrade.res
import app.berry.protocol.wire.MACHINE_DISPLAY_NAME_MAX_LENGTH
import app.berry.protocol.wire.Machine
import app.berry.protocol.wire.MachineSlotStatus
import app.berry.protocol.wire.MachineRecoveryItem
import app.berry.protocol.wire.RecoveryItemStatus
import app.berry.protocol.wire.RunnerSkew
import app.berry.protocol.wire.SessionRestartStaleJob
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

/**
 * Machines settings screen (web `/settings/machines` twin): online runners
 * from the live machine store, tap-a-name inline rename with the web save
 * semantics (unchanged draft = no request, empty name = back to hostname,
 * failure keeps the editor open with an inline error).
 *
 * P6p: for the hub's owner the page also counts the sessions that are online
 * ("N online sessions") and offers to restart them — all of them from the
 * header, one machine's from its row — through the run dialog below. Anyone
 * else sees neither the line nor the button, as on the web, and the hub's own
 * `403` stays the real enforcement.
 */
@Composable
fun MachinesScreen(
    viewModel: MachinesViewModel,
    onBack: () -> Unit,
    /**
     * The hub's agent model configuration state per machine, by machine id
     * (web `AgentModelConfigMachineStatus.state`); null/absent hides that
     * row's badge. The web shows it only to the owner — the caller decides,
     * as the web's token-namespace check does.
     */
    modelConfigStates: Map<String, String> = emptyMap(),
    /** Opens the model settings page from a badge (web navigates to `/settings/models`); null leaves the badge inert. */
    onOpenModelConfig: (() -> Unit)? = null,
    /** Whether this account is the hub's owner (`ns: "default"`): the web's gate for the restart controls. */
    isOwner: Boolean = false,
) {
    val machines by viewModel.machines.collectAsState()
    val online by viewModel.online.collectAsState()
    val restart by viewModel.restart.state.collectAsState()
    val upgradeViews by viewModel.upgradeViews.collectAsState()
    val recoveryStates by viewModel.recoveryStates.collectAsState()
    val attended by viewModel.attended.collectAsState()
    val coreUpgradeMachine = viewModel.coreUpgrade
    val coreUpgrade by (coreUpgradeMachine?.state ?: remember { MutableStateFlow(CoreUpgradeState()) })
        .collectAsState()
    val autoUpgradeEnabled by viewModel.autoUpgradeEnabled.collectAsState()
    val autoUpgradeBusy by viewModel.autoUpgradeBusy.collectAsState()
    val autoUpgradeError by viewModel.autoUpgradeError.collectAsState()
    LaunchedEffect(viewModel, isOwner) {
        // The switch is the owner's, like the restart controls: a tenant's token cannot change a hub-wide setting.
        if (isOwner) viewModel.loadAutoUpgrade()
        // The Core's own upgrade card is the owner's too, and it opens by
        // asking what an upgrade would move the Core to and whether one is
        // already going (a start another page or client made).
        if (isOwner) coreUpgradeMachine?.load()
    }
    val scope = rememberCoroutineScope()

    MachinesScreenContent(
        machines = machines,
        online = online,
        restart = restart,
        isOwner = isOwner,
        onBack = onBack,
        onRename = viewModel::rename,
        modelConfigStates = modelConfigStates,
        onOpenModelConfig = onOpenModelConfig,
        machineName = viewModel::machineName,
        sessionName = viewModel::sessionName,
        onAskAll = { viewModel.restart.ask() },
        onAskMachine = { machineId -> viewModel.restart.ask(listOf(machineId)) },
        onStart = { includeBusy -> scope.launch { viewModel.restart.start(includeBusy) } },
        onCancel = { scope.launch { viewModel.restart.cancel() } },
        onRetryFailed = { scope.launch { viewModel.restart.retryFailed() } },
        onResumeWatching = viewModel.restart::resumeWatching,
        onPreviewPlan = viewModel.restart::previewPlan,
        onClearStaleMeter = { meter -> scope.launch { viewModel.restart.clearStaleMeter(meter) } },
        onDismiss = viewModel.restart::dismiss,
        upgradeViews = upgradeViews,
        onUpgradeRunner = viewModel::upgradeRunner,
        onRecheckUpgrade = viewModel::recheckUpgrade,
        onDismissUpgrade = viewModel::dismissUpgrade,
        recoveryStates = recoveryStates,
        onCheckRecovery = viewModel::checkRecovery,
        attended = attended,
        coreUpgrade = if (isOwner && coreUpgradeMachine != null) {
            val machine = coreUpgradeMachine
            {
                CoreUpgradeSection(
                    state = coreUpgrade,
                    onCheck = machine::load,
                    onIdle = machine::startIdle,
                    onForced = machine::startForced,
                    onCancel = { scope.launch { machine.cancel() } },
                    onClose = machine::dismiss,
                )
            }
        } else {
            null
        },
        autoUpgrade = if (isOwner && viewModel.hasAutoUpgrade) {
            {
                AutoUpgradeSwitch(
                    enabled = autoUpgradeEnabled != false,
                    busy = autoUpgradeBusy,
                    error = autoUpgradeError,
                    onChange = viewModel::setAutoUpgrade,
                )
            }
        } else {
            null
        },
    )
}

/**
 * The page as it is drawn, with every fact handed in: the machines, the
 * sessions that are online, the run (if one is up) and whether this account is
 * the hub's owner. [MachinesScreen] collects those from its view model; a test
 * (or a preview) hands them over as they are.
 */
@Composable
internal fun MachinesScreenContent(
    machines: List<Machine>,
    online: OnlineSessions,
    restart: RestartSessionsState,
    isOwner: Boolean,
    onBack: () -> Unit,
    onRename: suspend (machineId: String, draft: String) -> RenameOutcome,
    modelConfigStates: Map<String, String> = emptyMap(),
    onOpenModelConfig: (() -> Unit)? = null,
    machineName: (String) -> String? = { null },
    sessionName: (String) -> String? = { null },
    onAskAll: () -> Unit = {},
    onAskMachine: (String) -> Unit = {},
    onStart: (Boolean) -> Unit = {},
    onCancel: () -> Unit = {},
    onRetryFailed: () -> Unit = {},
    onResumeWatching: () -> Unit = {},
    /** Ticking the confirm's box asks the hub's plan again with it (P6s). */
    onPreviewPlan: (Boolean) -> Unit = {},
    /** Removes one stale background-job record the plan named (P6s). */
    onClearStaleMeter: (SessionRestartStaleJob) -> Unit = {},
    onDismiss: () -> Unit = {},
    upgradeViews: Map<String, AgentUpgradeView> = emptyMap(),
    /** Starts one machine's Agent upgrade; the Boolean is the mode's `forced` half (null hides both buttons). */
    onUpgradeRunner: ((machineId: String, forced: Boolean) -> Unit)? = null,
    /** The four-minute note's exit: re-reads the device list, never resends an install. */
    onRecheckUpgrade: ((String) -> Unit)? = null,
    /** Drops this app's own upgrade note when nothing blocks it; null hides the control. */
    onDismissUpgrade: ((String) -> Unit)? = null,
    /** RFC 002's read-only recovery report per machine, by machine id. */
    recoveryStates: Map<String, MachineRecoveryUiState> = emptyMap(),
    /** Asks the hub for one machine's report again (a probe, never a rerun); null hides the check. */
    onCheckRecovery: ((String) -> Unit)? = null,
    /** Devices no OTA can reach, by machine id (web `useAttendedUpgrades`). */
    attended: Map<String, AttendedUpgradeNotice> = emptyMap(),
    /** The Core's own upgrade card, drawn above the list; null hides it (a non-owner, or a build without the reads). */
    coreUpgrade: (@Composable () -> Unit)? = null,
    /** The fleet-wide switch, drawn above the list; null hides it. */
    autoUpgrade: (@Composable () -> Unit)? = null,
) {
    // The restart controls stand down while a run of this page's own is open (web `restart.stage === 'idle'`).
    val idle = restart.stage == RestartStage.IDLE

    SettingsPage(
        title = stringResource(R.string.settings_machines),
        onBack = onBack,
        description = stringResource(R.string.settings_machines_summary),
    ) {
        if (isOwner) {
            RestartAllHeader(
                onlineCount = online.total,
                enabled = online.total > 0 && idle,
                onRestartAll = onAskAll,
            )
        }
        coreUpgrade?.invoke()
        MachineListContent(
            machines = machines,
            onRename = onRename,
            modelConfigStates = modelConfigStates,
            onOpenModelConfig = onOpenModelConfig,
            onlineOf = online::countFor,
            // The button is there whatever the run is doing and says so with `disabled`: one that vanishes moves the
            // row and takes the focus with it (web `restartDisabled`, 2026-12-11 audit; ported in P6t).
            onRestartMachine = if (isOwner) onAskMachine else null,
            restartEnabled = idle,
            upgradeViews = upgradeViews,
            onUpgradeRunner = if (isOwner) onUpgradeRunner else null,
            onRecheckUpgrade = if (isOwner) onRecheckUpgrade else null,
            onDismissUpgrade = if (isOwner) onDismissUpgrade else null,
            recoveryStates = recoveryStates,
            onCheckRecovery = onCheckRecovery,
            sessionName = sessionName,
        )
    }

    RestartSessionsDialog(
        state = restart,
        // What this ask would take: the page's online sessions, or one machine's.
        onlineCount = restart.machineIds?.sumOf { machineId -> online.countFor(machineId) } ?: online.total,
        machineName = machineName,
        sessionName = sessionName,
        onStart = onStart,
        onCancel = onCancel,
        onRetryFailed = onRetryFailed,
        onResumeWatching = onResumeWatching,
        onPreviewPlan = onPreviewPlan,
        onClearStaleMeter = onClearStaleMeter,
        onDismiss = onDismiss,
    )
}

/**
 * The page's head line and its button (web `settings.machines.restartAll.onlineCount`
 * + `.button`): what the button would take is said before the confirm is, so the
 * count is never the first thing the operator sees of it. The line is the page's
 * status line (`role="status"`), and the button stands down while a run is open.
 */
@Composable
private fun RestartAllHeader(onlineCount: Int, enabled: Boolean, onRestartAll: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = stringResource(R.string.restart_all_online_count, onlineCount),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.berry.hint,
            modifier = Modifier
                .weight(1f)
                .testTag("restart-online-count")
                // The web's `role="status"`: a count that changes as sessions come and go says itself, politely.
                .semantics { liveRegion = LiveRegionMode.Polite },
        )
        BerryButton(
            label = stringResource(R.string.restart_all_button),
            onClick = onRestartAll,
            enabled = enabled,
            variant = BerryButtonVariant.Outline,
            size = BerryButtonSize.Small,
            modifier = Modifier.testTag("restart-all-button"),
        )
    }
}

/** The web's page: a titled card with a row per machine, hairlines between — or one line saying none is online. Also the preview body. */
@Composable
internal fun MachineListContent(
    machines: List<Machine>,
    onRename: suspend (machineId: String, draft: String) -> RenameOutcome,
    modelConfigStates: Map<String, String> = emptyMap(),
    onOpenModelConfig: (() -> Unit)? = null,
    /** How many of a machine's sessions are online (web `onlineOf`); the row's restart button takes that many. */
    onlineOf: (String) -> Int = { 0 },
    /** Asks about one machine's sessions (web `askRestart({ machineIds: [machine.id] })`); null hides the button. */
    onRestartMachine: ((String) -> Unit)? = null,
    /** Whether that button may be pressed now: false while a run (or a confirm) of this page's own is open. */
    restartEnabled: Boolean = true,
    upgradeViews: Map<String, AgentUpgradeView> = emptyMap(),
    /** Starts one machine's Agent upgrade; the Boolean is the mode's `forced` half (null hides both buttons). */
    onUpgradeRunner: ((machineId: String, forced: Boolean) -> Unit)? = null,
    /** The four-minute note's exit: re-reads the device list, never resends an install. */
    onRecheckUpgrade: ((String) -> Unit)? = null,
    /** Drops this app's own upgrade note when nothing blocks it; null hides the control. */
    onDismissUpgrade: ((String) -> Unit)? = null,
    recoveryStates: Map<String, MachineRecoveryUiState> = emptyMap(),
    onCheckRecovery: ((String) -> Unit)? = null,
    /** Devices no OTA can reach, by machine id (web `useAttendedUpgrades`). */
    attended: Map<String, AttendedUpgradeNotice> = emptyMap(),
    /** The fleet-wide switch, drawn above the list; null hides it (a non-owner, or a build without the read). */
    autoUpgrade: (@Composable () -> Unit)? = null,
    /** A session's name for the recovery report's rows, when the list still holds it. */
    sessionName: (String) -> String? = { null },
) {
    autoUpgrade?.invoke()
    SettingsSection(title = stringResource(R.string.machines_your)) {
        if (machines.isEmpty()) {
            // web: `px-3 py-3 text-sm` in the hint color
            Text(
                text = stringResource(R.string.machines_empty),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.berry.hint,
                modifier = Modifier.padding(12.dp),
            )
        } else {
            machines.forEachIndexed { index, machine ->
                if (index > 0) SettingsDivider()
                key(machine.id) {
                    MachineRow(
                        machine = machine,
                        onRename = onRename,
                        modelConfigState = modelConfigStates[machine.id],
                        onOpenModelConfig = onOpenModelConfig,
                        onlineCount = onlineOf(machine.id),
                        onRestart = onRestartMachine?.let { ask -> { ask(machine.id) } },
                        restartEnabled = restartEnabled,
                        upgradeView = upgradeViews[machine.id],
                        onUpgradeRunner = if (
                            onUpgradeRunner != null
                            && machine.active
                            && RunnerSkew.CAPABILITY_UPGRADE_RUNNER in (machine.metadata?.capabilities ?: emptyList())
                        ) {
                            { forced -> onUpgradeRunner(machine.id, forced) }
                        } else {
                            null
                        },
                        onRecheckUpgrade = onRecheckUpgrade?.let { recheck -> { recheck(machine.id) } },
                        onDismissUpgrade = onDismissUpgrade?.let { dismiss -> { dismiss(machine.id) } },
                        recoveryState = recoveryStates[machine.id],
                        onCheckRecovery = onCheckRecovery?.let { check -> { check(machine.id) } },
                        attended = attended[machine.id],
                        sessionName = sessionName,
                    )
                }
            }
        }
    }
}

/**
 * Web `settings.machines.autoUpgrade`: the hub upgrades a device that is behind on its own, through the signed OTA a
 * manual upgrade takes. One switch, one request — a body carrying two settings is refused by the hub.
 */
@Composable
fun AutoUpgradeSwitch(
    enabled: Boolean,
    busy: Boolean,
    error: String?,
    onChange: (Boolean) -> Unit,
) {
    SettingsSection(title = stringResource(R.string.machines_auto_upgrade_title)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = stringResource(R.string.machines_auto_upgrade_label),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.berryTokens.fg,
                )
                Text(
                    text = error ?: stringResource(R.string.machines_auto_upgrade_description),
                    style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.5.sp),
                    color = MaterialTheme.berry.hint,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
            BerrySwitch(
                checked = enabled,
                onCheckedChange = onChange,
                enabled = !busy,
                modifier = Modifier.testTag("machines-auto-upgrade-switch"),
            )
        }
    }
}

/**
 * One machine row (web `MachineRow`): 12px of padding around at least 36px —
 * the name at 14/20 medium (tap it to rename) over the host and the platform
 * at 12px in the hint color, 2px below. While the name is edited it is the
 * web's input: an 8px-cornered box with a hairline that takes the link color
 * while it has the focus.
 *
 * The editor closes three ways, as the web's does: Done on the keyboard saves
 * (Enter there), losing the focus saves (the web's `onBlur`), and back or
 * Escape gives the name up without sending anything. A save the hub refuses
 * keeps the editor and says so 4px under the row. One request per save: the
 * field is disabled while the request is in flight, and disabling a focused
 * field is itself a blur — the guard in `save` is what keeps that to one.
 */
@Composable
internal fun MachineRow(
    machine: Machine,
    onRename: suspend (machineId: String, draft: String) -> RenameOutcome,
    /** The machine's model-config sync state (web `ModelConfigBadge`); null hides the badge. */
    modelConfigState: String? = null,
    /** Opens the model settings page from the badge; null leaves it inert (web navigates to `/settings/models`). */
    onOpenModelConfig: (() -> Unit)? = null,
    /** How many of this machine's sessions are online: what its restart button would take. */
    onlineCount: Int = 0,
    /** Asks about this machine's sessions; null hides the button (a non-owner has no such action). */
    onRestart: (() -> Unit)? = null,
    /** False while a run of the page's own is open: the button stays where it is, and waits. */
    restartEnabled: Boolean = true,
    /** The folded upgrade view (live `runnerState.upgrade` + this app's request); null when nothing is known. */
    upgradeView: AgentUpgradeView? = null,
    /**
     * Starts this machine's Agent upgrade; `false` (the idle button) keeps
     * every conversation running, `true` (the forced button) stops the busy
     * ones first — the confirm below is the forced half's gate. Null hides
     * both buttons.
     */
    onUpgradeRunner: ((forced: Boolean) -> Unit)? = null,
    /** The four-minute note's exit: re-reads the device list, never resends; null hides the control. */
    onRecheckUpgrade: (() -> Unit)? = null,
    /** Drops this app's own upgrade note when nothing blocks it; null hides the control. */
    onDismissUpgrade: (() -> Unit)? = null,
    /** This machine's read-only recovery report state (RFC 002); null = never asked. */
    recoveryState: MachineRecoveryUiState? = null,
    /** Asks the hub for the report again; null hides the check entirely. */
    onCheckRecovery: (() -> Unit)? = null,
    /** This device predates remote upgrade: say which release it needs and give the command, instead of a button. */
    attended: AttendedUpgradeNotice? = null,
    /** A session's name as the report's rows say it, when the list still holds it. */
    sessionName: (String) -> String? = { null },
) {
    var editing by rememberSaveable(machine.id) { mutableStateOf(false) }
    var draft by rememberSaveable(machine.id) { mutableStateOf("") }
    var error by rememberSaveable(machine.id) { mutableStateOf(false) }
    var saving by remember(machine.id) { mutableStateOf(false) }
    /** The forced upgrade's confirm: the destructive action never sends without it. */
    var askForcedUpgrade by rememberSaveable(machine.id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun startEditing() {
        draft = machine.metadata?.displayName ?: ""
        error = false
        editing = true
    }

    fun save() {
        // One request per save, however many ways it was asked for. The web twin
        // records the same thing with a ref (`savingRef`), and for the same two
        // reasons: the field is disabled under `saving`, and disabling a focused
        // field forces a blur — so a single Enter reaches `save` twice. The flag is
        // set here, before the coroutine starts, so the second call (in the same
        // frame, from that blur) already sees it; a guard inside the coroutine
        // would be too late.
        if (saving) return
        saving = true
        scope.launch {
            try {
                when (onRename(machine.id, draft)) {
                    RenameOutcome.Saved, RenameOutcome.Unchanged -> {
                        editing = false
                        error = false
                    }
                    // The hub refused: the editor stays, with what was typed and
                    // the reason under it, so the operator can try again.
                    RenameOutcome.Failed -> error = true
                }
            } finally {
                saving = false
            }
        }
    }

    /**
     * Losing the focus saves, as the web's `onBlur={save}` does: tapping away is
     * how a rename is committed on a page whose only buttons are somewhere else.
     *
     * Only while the editor is still open, though. Escape, back, and a save that
     * landed all close the editor, and closing it clears the focus too — that
     * last report arrives after `editing` is already false, so it is recognised
     * here and sends nothing. (Without the check, Escape would save the name it
     * was asked to give up: the editor's own departure would look like a blur.)
     */
    fun saveOnBlur() {
        if (editing) save()
    }

    fun cancelEditing() {
        // Close first, then let the field go: the blur that follows is the editor
        // leaving, and [saveOnBlur] must not mistake it for a save.
        editing = false
        error = false
    }

    // The web's Escape: while a name is being edited, back gives it up instead of leaving the page.
    BackHandler(enabled = editing) { cancelEditing() }

    val title = MachinesUi.title(machine)
    val renameLabel = stringResource(R.string.machines_rename, title)
    // The button names this machine: "Restart this machine's sessions" is the same label on every row, and a screen
    // reader listing them has nothing to tell one from another (WCAG 2.4.6 / 2.5.3; web `machineButtonFor`).
    val restartLabel = stringResource(R.string.restart_all_machine_button_for, title)
    Column(modifier = Modifier.fillMaxWidth().padding(12.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                if (editing) {
                    // The web's input at the page's small size (`SettingsTextField`'s
                    // compact height), the machines page's own field so the row can also
                    // answer a blur.
                    BerryTextField(
                        value = draft,
                        onValueChange = { draft = it },
                        enabled = !saving,
                        placeholder = machine.metadata?.host ?: stringResource(R.string.machines_name_hint),
                        label = renameLabel,
                        tag = "machine-name-field",
                        onDone = ::save,
                        onEscape = ::cancelEditing,
                        onFocusLost = ::saveOnBlur,
                        modifier = Modifier.fillMaxWidth(),
                        maxLength = MACHINE_DISPLAY_NAME_MAX_LENGTH,
                        autoFocus = true,
                        size = BerryTextFieldSize.Compact,
                    )
                } else {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                        color = MaterialTheme.berryTokens.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = !saving, role = Role.Button, onClick = ::startEditing)
                            .semantics { contentDescription = renameLabel },
                    )
                }
                MachinesUi.subtitle(machine)?.let { subtitle ->
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.5.sp),
                        color = MaterialTheme.berry.hint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
                // W0-11 / P12 card fields: build identity, A/B slot + generation + role, and
                // in-flight turn leases from the same MachineDto the web card reads.
                val slotStatus = MachineSlotStatus.of(machine)
                val cardParts = mutableListOf<String>()
                machine.metadata?.runnerBuild?.takeIf { it.isNotBlank() }?.let {
                    cardParts.add(stringResource(R.string.machines_card_build, it))
                }
                slotStatus.slot?.let { cardParts.add(stringResource(R.string.machines_card_slot, it)) }
                slotStatus.generation?.let { cardParts.add(stringResource(R.string.machines_card_generation, it)) }
                slotStatus.role?.let { cardParts.add(stringResource(R.string.machines_card_role, it)) }
                machine.lease?.let { lease ->
                    val noun = stringResource(
                        if (lease.inFlight == 1) R.string.machines_card_lease_singular
                        else R.string.machines_card_lease_plural,
                    )
                    cardParts.add(
                        stringResource(R.string.machines_card_lease_in_flight, lease.inFlight, noun),
                    )
                    lease.leaseExpiresAt?.let {
                        cardParts.add(stringResource(R.string.machines_card_lease_expires, nextCheckWords(it)))
                    }
                }
                machine.drainingUntil?.let {
                    cardParts.add(stringResource(R.string.machines_card_draining, nextCheckWords(it)))
                }
                if (cardParts.isNotEmpty()) {
                    Text(
                        text = cardParts.joinToString(" · "),
                        style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.5.sp),
                        color = MaterialTheme.berry.hint,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 2.dp).testTag("machine-card-meta-${machine.id}"),
                    )
                }
                // Same MachineDto.health source as Web's machines page; unknown/old runners show no line.
                MachineHealthUi.present(machine.health, machine.metadata?.platform)?.let { health ->
                    Text(
                        text = machineHealthInline(health, stringResource(R.string.sessions_machine_health_disk_inline)),
                        style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.5.sp),
                        color = MaterialTheme.berry.hint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 2.dp).testTag("machine-health-inline"),
                    )
                }
                // A device no OTA can reach: the release it should take and the one command that does it. The web's
                // row says the same thing (`settings.machines.attended`), with a copy button.
                attended?.let { notice ->
                    Column(
                        modifier = Modifier
                            .padding(top = 4.dp)
                            .testTag("machine-attended-${machine.id}"),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.machines_attended_title),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.berryTokens.fg,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = notice.fromVersion?.let { from ->
                                stringResource(R.string.machines_attended_transition, from, notice.targetVersion)
                            } ?: stringResource(R.string.machines_attended_version_unknown, notice.targetVersion),
                            style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.5.sp),
                            color = MaterialTheme.berry.hint,
                        )
                        Text(
                            text = notice.command,
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                            color = MaterialTheme.berryTokens.fg,
                            modifier = Modifier.testTag("machine-attended-command-${machine.id}"),
                        )
                    }
                }
                // Web `ModelConfigBadge`: under the subtitle, one read-only line
                // of how far this machine is with the hub's model configuration.
                modelConfigState?.let { state ->
                    ModelConfigBadge(state = state, onOpen = onOpenModelConfig)
                }
            }
            // One machine's sessions only: the same dialog, asked about this machine (web `MachineRow`).
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                if (onUpgradeRunner != null) {
                    // The two modes a runner upgrade can take (the same
                    // `mode` field the Core's own upgrade posts): the plain
                    // upgrade waits for the machine to go quiet, and the
                    // destructive one next to it stops the busy
                    // conversations first — which is why it asks for a
                    // confirm before it sends anything.
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp), horizontalAlignment = Alignment.End) {
                        // Web: disabled while anything owns the upgrade (a live
                        // manager on the device — another client's or the Core's
                        // auto loop — or this app's own unconfirmed request). The
                        // label only says "Upgrading…" while it is truly busy; a
                        // verification prompt keeps the honest label.
                        val blocked = upgradeView?.blocked == true
                        val verify = upgradeView?.verify == true
                        val ver = machine.metadata?.happyCliVersion?.takeIf { it.isNotBlank() }
                        BerryButton(
                            label = if (blocked && !verify) {
                                stringResource(R.string.machines_upgrading_runner)
                            } else {
                                stringResource(R.string.machines_upgrade_runner) + (ver?.let { " ($it)" } ?: "")
                            },
                            onClick = { onUpgradeRunner(false) },
                            enabled = !saving && !blocked,
                            variant = BerryButtonVariant.Outline,
                            size = BerryButtonSize.Small,
                            modifier = Modifier.testTag("upgrade-runner-button"),
                        )
                        BerryButton(
                            label = stringResource(R.string.machines_upgrade_runner_now),
                            onClick = { askForcedUpgrade = true },
                            enabled = !saving && !blocked,
                            variant = BerryButtonVariant.Destructive,
                            size = BerryButtonSize.Small,
                            modifier = Modifier.testTag("upgrade-runner-forced-button"),
                        )
                    }
                }
                if (onRestart != null && onlineCount > 0) {
                    BerryButton(
                        // The visible label is the short one; the row's own name travels in the button's label.
                        label = stringResource(R.string.restart_all_machine_button),
                        onClick = onRestart,
                        enabled = !saving && restartEnabled,
                        variant = BerryButtonVariant.Outline,
                        size = BerryButtonSize.Small,
                        modifier = Modifier
                            .testTag("restart-machine-button")
                            .semantics { contentDescription = restartLabel },
                    )
                }
            }
        }
        upgradeView?.note?.let { note ->
            val red = if (MaterialTheme.berryTokens.isDark) BerryPalette.red400 else BerryPalette.red600
            Text(
                text = when (note) {
                    is AgentUpgradeNote.Running -> stringResource(note.res(), note.version)
                    else -> stringResource(note.res())
                },
                style = MaterialTheme.typography.bodySmall,
                color = if (upgradeView.failed) red else MaterialTheme.berry.hint,
                modifier = Modifier
                    .padding(top = 4.dp)
                    .testTag("machine-upgrade-note")
                    // Progress is heard politely; a failure interrupts (web `role`).
                    .semantics { liveRegion = if (upgradeView.failed) LiveRegionMode.Assertive else LiveRegionMode.Polite },
            )
            // The four-minute verification prompt keeps its honest label and
            // gains the read-only exit: re-check the device, never resend.
            if (upgradeView.verify && onRecheckUpgrade != null) {
                TextButton(
                    onClick = onRecheckUpgrade,
                    modifier = Modifier.padding(start = 4.dp).testTag("machine-upgrade-recheck"),
                ) {
                    Text(stringResource(R.string.agent_upgrade_recheck), style = MaterialTheme.typography.labelMedium)
                }
            }
            if (!upgradeView.blocked && upgradeView.progress == null && onDismissUpgrade != null) {
                TextButton(
                    onClick = onDismissUpgrade,
                    modifier = Modifier.padding(start = 4.dp).testTag("machine-upgrade-dismiss"),
                ) {
                    Text(stringResource(R.string.agent_upgrade_dismiss), style = MaterialTheme.typography.labelMedium)
                }
            }
        }
        // The hub's own sentence from this app's last answer, under the note
        // (its words, never a raw body).
        upgradeView?.message?.takeIf { it.isNotBlank() }?.let { message ->
            val red = if (MaterialTheme.berryTokens.isDark) BerryPalette.red400 else BerryPalette.red600
            Text(
                text = message,
                style = MaterialTheme.typography.bodySmall,
                color = if (upgradeView.isError) red else MaterialTheme.berry.hint,
                modifier = Modifier.padding(top = 4.dp).testTag("machine-upgrade-status"),
            )
        }
        MachineRecoverySection(
            state = recoveryState,
            onCheck = onCheckRecovery,
            sessionName = sessionName,
        )
        if (editing && error) {
            // web: `mt-1 text-xs text-red-600 dark:text-red-400`
            val red = if (MaterialTheme.berryTokens.isDark) BerryPalette.red400 else BerryPalette.red600
            Text(
                text = stringResource(R.string.machines_rename_error),
                style = MaterialTheme.typography.bodySmall,
                color = red,
                modifier = Modifier.padding(top = 4.dp).testTag("machine-rename-error"),
            )
        }
    }

    // The forced upgrade's confirm: the mode stops the conversations running
    // on this device, so the destructive action says that and asks before it
    // sends anything (the idle button needs no confirm — it waits by design).
    if (askForcedUpgrade && onUpgradeRunner != null) {
        val upgrade = onUpgradeRunner
        BerryAlertDialog(
            onDismissRequest = { askForcedUpgrade = false },
            title = { Text(stringResource(R.string.machines_upgrade_forced_title)) },
            text = { Text(stringResource(R.string.machines_upgrade_forced_text)) },
            confirmButton = {
                BerryButton(
                    label = stringResource(R.string.machines_upgrade_forced_confirm),
                    onClick = {
                        askForcedUpgrade = false
                        upgrade(true)
                    },
                    variant = BerryButtonVariant.Destructive,
                    modifier = Modifier.testTag("upgrade-runner-forced-confirm"),
                )
            },
            dismissButton = {
                BerryDialogDismissButton(
                    label = stringResource(R.string.settings_cancel),
                    onClick = { askForcedUpgrade = false },
                )
            },
        )
    }
}

/**
 * Web `stateLabel` (`agentModelConfigLabels.ts`): the machine's model-config
 * sync state in words, one pair per wire value. A state this version has no
 * words for returns null and the badge is not drawn (the web's type check
 * refuses to build until a value has words; hiding is this port's degrade).
 */
@StringRes
internal fun modelConfigStateLabel(state: String): Int? = when (state) {
    "inert" -> R.string.settings_models_state_inert
    "synced" -> R.string.settings_models_state_synced
    "drifted" -> R.string.settings_models_state_drifted
    "conflict" -> R.string.settings_models_state_conflict
    "error" -> R.string.settings_models_state_error
    "pending" -> R.string.settings_models_state_pending
    "offline" -> R.string.settings_models_state_offline
    "needs-upgrade" -> R.string.settings_models_state_needs_upgrade
    "unsupported" -> R.string.settings_models_state_unsupported
    else -> null
}

/**
 * One recovery-ticket status in words (RFC 002's own vocabulary): a value this
 * version has no words for is `null`-verdict and the row says "Unknown" — it
 * is never folded into recovered or cancelled, because silence is unverified.
 */
@StringRes
internal fun recoveryStatusWords(status: RecoveryItemStatus?): Int = when (status) {
    RecoveryItemStatus.PENDING -> R.string.machines_recovery_status_pending
    RecoveryItemStatus.EXECUTING -> R.string.machines_recovery_status_executing
    RecoveryItemStatus.VERIFYING -> R.string.machines_recovery_status_verifying
    RecoveryItemStatus.RECOVERED -> R.string.machines_recovery_status_recovered
    RecoveryItemStatus.WAITING -> R.string.machines_recovery_status_waiting
    RecoveryItemStatus.UNCERTAIN -> R.string.machines_recovery_status_uncertain
    RecoveryItemStatus.ATTENTION -> R.string.machines_recovery_status_attention
    RecoveryItemStatus.CANCELLED -> R.string.machines_recovery_status_cancelled
    null -> R.string.machines_recovery_status_unknown
}

/**
 * The device page's read-only recovery report (RFC 002 §6): one check that
 * only asks, the totals of how far the Core's own tickets are, the tickets
 * themselves — what needs a human first — and the sentence that keeps the
 * report honest: a restored session is not a completed task.
 *
 * A 404 from an older Core says exactly that (`unsupported`), never "nothing
 * to recover": the absent route is not an empty report, let alone a clean
 * one. A machine the Core no longer lists retires the last report rather
 * than dress an offline device up in stale numbers.
 */
@Composable
internal fun MachineRecoverySection(
    state: MachineRecoveryUiState?,
    onCheck: (() -> Unit)?,
    sessionName: (String) -> String?,
    modifier: Modifier = Modifier,
) {
    if (
        onCheck == null && state?.report == null && state?.error == null &&
        state?.unsupported != true && state?.machineMissing != true
    ) return
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(top = 6.dp)
            .testTag("machine-recovery"),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = stringResource(R.string.machines_recovery_title),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.berry.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (onCheck != null) {
                val checking = state?.checking == true
                BerryButton(
                    label = stringResource(
                        if (checking) R.string.machines_recovery_checking else R.string.machines_recovery_check,
                    ),
                    onClick = onCheck,
                    enabled = !checking,
                    variant = BerryButtonVariant.Outline,
                    size = BerryButtonSize.Small,
                    modifier = Modifier.testTag("machine-recovery-check"),
                )
            }
        }
        if (state?.unsupported == true) {
            Text(
                text = stringResource(R.string.machines_recovery_unsupported),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.berry.hint,
                modifier = Modifier.padding(top = 4.dp).testTag("machine-recovery-unsupported"),
            )
        }
        if (state?.machineMissing == true) {
            Text(
                text = stringResource(R.string.machines_recovery_machine_missing),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.berry.hint,
                modifier = Modifier.padding(top = 4.dp).testTag("machine-recovery-machine-missing"),
            )
        }
        state?.error?.takeIf { it.isNotBlank() }?.let { error ->
            val red = if (MaterialTheme.berryTokens.isDark) BerryPalette.red400 else BerryPalette.red600
            val detail = stringResource(R.string.machines_recovery_failed)
            Text(
                text = "$detail: $error",
                style = MaterialTheme.typography.bodySmall,
                color = red,
                modifier = Modifier.padding(top = 4.dp).testTag("machine-recovery-error"),
            )
        }
        state?.report?.let { report ->
            if (report.items.isEmpty()) {
                Text(
                    text = stringResource(R.string.machines_recovery_empty),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.berry.hint,
                    modifier = Modifier.padding(top = 4.dp).testTag("machine-recovery-summary"),
                )
            } else {
                Text(
                    text = stringResource(
                        R.string.machines_recovery_summary,
                        report.total,
                        report.recovered,
                        report.inProgress,
                        report.waiting,
                        report.needsReview,
                    ),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.berryTokens.fg,
                    modifier = Modifier
                        .padding(top = 4.dp)
                        .testTag("machine-recovery-summary")
                        // The web's status line: totals that change as the hub
                        // answers say themselves, politely.
                        .semantics { liveRegion = LiveRegionMode.Polite },
                )
                if (report.cancelled > 0) {
                    Text(
                        text = stringResource(R.string.machines_recovery_cancelled, report.cancelled),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.berry.hint,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
            }
            // The report's one invariant sentence (RFC 002: "恢复会话不等于
            // 恢复任务"): it is drawn with every report, empty or not, so no
            // count of "recovered" is ever read as tasks that finished.
            Text(
                text = stringResource(R.string.machines_recovery_task_note),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.berry.hint,
                modifier = Modifier.padding(top = 2.dp).testTag("machine-recovery-task-note"),
            )
            report.ordered.forEach { item ->
                MachineRecoveryItemRow(item = item, sessionName = sessionName)
            }
        }
    }
}

/**
 * One ticket of the recovery report: the session it belongs to and the hub's
 * status word on the first line, the hub's own reason under it, and — when
 * the hub said so — how many attempts were made and when it checks again.
 */
@Composable
private fun MachineRecoveryItemRow(
    item: MachineRecoveryItem,
    sessionName: (String) -> String?,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(top = 4.dp)
            .testTag("machine-recovery-item"),
    ) {
        val label = sessionName(item.sessionId)?.takeIf { it.isNotBlank() } ?: item.sessionId.take(8)
        val status = stringResource(recoveryStatusWords(item.verdict))
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = label,
                style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
                color = MaterialTheme.berryTokens.fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Text(
                text = status,
                style = MaterialTheme.typography.labelSmall,
                color = when (item.verdict) {
                    RecoveryItemStatus.RECOVERED, RecoveryItemStatus.CANCELLED -> MaterialTheme.berry.hint
                    RecoveryItemStatus.UNCERTAIN, RecoveryItemStatus.ATTENTION -> MaterialTheme.colorScheme.error
                    else -> MaterialTheme.berryTokens.fg
                },
                maxLines = 1,
            )
        }
        item.reason.takeIf { it.isNotBlank() }?.let { reason ->
            Text(
                text = reason,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.berry.hint,
                modifier = Modifier.padding(top = 1.dp),
            )
        }
        val facts = buildList {
            if (item.attempts > 0) add(stringResource(R.string.machines_recovery_attempts, item.attempts))
            item.nextCheckAt?.let { at ->
                add(stringResource(R.string.machines_recovery_next_check, nextCheckWords(at)))
            }
        }
        if (facts.isNotEmpty()) {
            Text(
                text = facts.joinToString(" · "),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.berry.hint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** The hub's next-check stamp in the device's own clock words (Core time rendered as a local time). */
internal fun nextCheckWords(epochMs: Long): String =
    DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(epochMs))

/**
 * Web `ModelConfigBadge`: read-only, `mt-0.5 truncate text-xs` in the hint
 * colour — "Model config: {state}" — leading to the page that manages it.
 * Without [onOpen] (a caller that cannot navigate) the line stays as
 * information, inert, the way the web's span would be.
 */
@Composable
private fun ModelConfigBadge(state: String, onOpen: (() -> Unit)?, modifier: Modifier = Modifier) {
    val label = modelConfigStateLabel(state) ?: return
    val words = stringResource(label)
    val text = stringResource(R.string.settings_models_badge, words)
    val action = if (onOpen != null) Modifier.clickable(role = Role.Button, onClick = onOpen) else Modifier
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.berry.hint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier
            .padding(top = 2.dp)
            .fillMaxWidth()
            .then(action)
            .testTag("machine-model-config-badge"),
    )
}
