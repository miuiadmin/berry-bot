package app.berry.next.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import app.berry.next.BackgroundTaskInfo
import app.berry.next.CompactionInfo
import app.berry.next.ErrorInfo
import app.berry.next.GoalCommandInfo
import app.berry.next.GoalInfo
import app.berry.next.NoticeInfo
import app.berry.next.PlanInfo
import app.berry.next.SubagentInfo
import app.berry.next.WorkflowInfo

// Canonical mode vocabulary (mirrors `shared/src/modes.ts` / web-next MODE_VOCAB).
private val MODE_VOCAB = listOf(
    "default",
    "acceptEdits",
    "auto",
    "bypassPermissions",
    "plan",
    "ask",
    "debug",
    "autoReview",
    "read-only",
    "safe-yolo",
    "yolo",
    "request-review",
    "always-proceed",
)

private val CARD_BG = Color(0x14000000)
private val OK_COLOR = Color(0xFF2E7D32)
private val WARN_COLOR = Color(0xFFEF6C00)
private val BAD_COLOR = Color(0xFFC62828)
private val INFO_COLOR = Color(0xFF1565C0)

// ---------------------------------------------------------------------------
// Mode status strip + selection dialog
// ---------------------------------------------------------------------------

@Composable
fun ModeStatusCard(
    permissionMode: String?,
    interactionMode: String?,
    busy: Boolean,
    error: String?,
    note: String?,
    onEdit: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(CARD_BG, RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "模式",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f),
            )
            if (busy) {
                Text("应用中…", style = MaterialTheme.typography.labelSmall, color = WARN_COLOR)
                Spacer(Modifier.padding(2.dp))
            }
            TextButton(onClick = onEdit, enabled = !busy) { Text("修改") }
        }
        Text(
            text = "权限模式: ${permissionMode?.takeIf { it.isNotBlank() } ?: "未设置"} · " +
                "交互模式: ${interactionMode?.takeIf { it.isNotBlank() } ?: "未设置"}",
            style = MaterialTheme.typography.bodySmall,
        )
        error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        note?.let { Text(it, color = OK_COLOR, style = MaterialTheme.typography.bodySmall) }
    }
}

@Composable
fun ModeDialog(
    initialPermission: String?,
    initialInteraction: String?,
    onDismiss: () -> Unit,
    onApply: (String?, String?) -> Unit,
) {
    var permission by remember(initialPermission) { mutableStateOf(initialPermission.orEmpty()) }
    var interaction by remember(initialInteraction) { mutableStateOf(initialInteraction.orEmpty()) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("会话模式") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                ModeSelector(
                    label = "权限模式",
                    value = permission,
                    current = initialPermission,
                    onSelect = { permission = it },
                )
                ModeSelector(
                    label = "交互模式",
                    value = interaction,
                    current = initialInteraction,
                    onSelect = { interaction = it },
                )
                Text(
                    text = "只提交与当前值不同的轴；成功后显示立即更新，并由 snapshot / session.mode.changed 事件刷新。",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        confirmButton = {
            Button(onClick = { onApply(permission.ifBlank { null }, interaction.ifBlank { null }) }) {
                Text("应用模式")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        },
    )
}

@Composable
private fun ModeSelector(
    label: String,
    value: String,
    current: String?,
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    val options = buildList {
        val modes = MODE_VOCAB.toMutableList()
        if (!current.isNullOrBlank() && !modes.contains(current)) modes.add(0, current)
        modes.forEach { add(it) }
    }
    Box {
        OutlinedButton(
            onClick = { expanded = true },
            modifier = Modifier.fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
        ) {
            Text("$label: ${value.ifBlank { "（未设置）" }}", maxLines = 1)
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            DropdownMenuItem(
                text = { Text("（未设置）") },
                onClick = {
                    onSelect("")
                    expanded = false
                },
            )
            options.forEach { mode ->
                DropdownMenuItem(
                    text = { Text(mode) },
                    onClick = {
                        onSelect(mode)
                        expanded = false
                    },
                )
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Goal section: current goal + set/show/pause/resume/clear + command history
// ---------------------------------------------------------------------------

@Composable
fun GoalSection(
    sessionId: String,
    goal: GoalInfo?,
    commands: List<GoalCommandInfo>,
    busy: Boolean,
    error: String?,
    note: String?,
    onCommand: (String, String?, Long?, () -> Unit) -> Unit,
) {
    var objective by remember(sessionId) { mutableStateOf("") }
    var budgetText by remember(sessionId) { mutableStateOf("") }
    var inputError by remember(sessionId) { mutableStateOf<String?>(null) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(CARD_BG, RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "Goal",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = goal?.status ?: "none",
                style = MaterialTheme.typography.labelSmall,
                color = if (goal == null) MaterialTheme.colorScheme.onSurfaceVariant else INFO_COLOR,
            )
        }
        if (goal != null) {
            Text(
                text = goal.progressText,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(text = goal.objective, style = MaterialTheme.typography.bodyMedium)
            goal.lastReason?.takeIf { it.isNotBlank() }?.let {
                Text(
                    text = "reason: $it",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        } else {
            Text(
                text = "当前无 goal（none）",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        OutlinedTextField(
            value = objective,
            onValueChange = {
                objective = it
                inputError = null
            },
            placeholder = { Text("objective（设置目标必填，≤4000 字符）") },
            modifier = Modifier.fillMaxWidth(),
            enabled = !busy,
            maxLines = 3,
        )
        OutlinedTextField(
            value = budgetText,
            onValueChange = {
                budgetText = it
                inputError = null
            },
            placeholder = { Text("tokenBudget（可选，≥0 整数）") },
            modifier = Modifier.fillMaxWidth(),
            enabled = !busy,
            singleLine = true,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Button(
                onClick = {
                    val obj = objective.trim()
                    val rawBudget = budgetText.trim()
                    when {
                        obj.isEmpty() -> inputError = "设置目标需要非空的 objective"
                        obj.length > 4000 -> inputError = "objective 不能超过 4000 字符"
                        else -> {
                            val budget = if (rawBudget.isEmpty()) null else rawBudget.toLongOrNull()
                            if (rawBudget.isNotEmpty() && (budget == null || budget < 0)) {
                                inputError = "tokenBudget 必须是非负整数（当前 \"$rawBudget\"）"
                            } else {
                                inputError = null
                                onCommand("set", obj, budget) {
                                    objective = ""
                                    budgetText = ""
                                }
                            }
                        }
                    }
                },
                enabled = !busy,
                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
            ) {
                Text("设置目标")
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            OutlinedButton(
                onClick = { onCommand("show", null, null) {} },
                enabled = !busy,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
            ) { Text("刷新 (show)") }
            OutlinedButton(
                onClick = { onCommand("pause", null, null) {} },
                enabled = !busy && goal != null,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
            ) { Text("暂停") }
            OutlinedButton(
                onClick = { onCommand("resume", null, null) {} },
                enabled = !busy && goal != null,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
            ) { Text("恢复") }
            OutlinedButton(
                onClick = { onCommand("clear", null, null) {} },
                enabled = !busy && goal != null,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
            ) { Text("清除") }
        }
        if (busy) {
            Text(
                text = "goal 命令发送中…",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        inputError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        note?.let { Text(it, color = OK_COLOR, style = MaterialTheme.typography.bodySmall) }

        if (commands.isNotEmpty()) {
            val recent = commands.takeLast(5).reversed()
            Text(
                text = "goal.command 历史（最近 ${recent.size}/${commands.size} 条）",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            recent.forEach { command ->
                val bits = buildList {
                    add(command.action.ifBlank { "?" })
                    if (command.executedLocally == true) add("local")
                    command.objective?.takeIf { it.isNotBlank() }?.let { add(it.truncate(80)) }
                    command.seq?.let { add("#$it") }
                }
                Text(
                    text = bits.joinToString(" · "),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Plan card + approve / reject controls (proposed_plan only)
// ---------------------------------------------------------------------------

@Composable
fun PlanSection(
    plan: PlanInfo,
    busy: Boolean,
    error: String?,
    note: String?,
    onDecision: (String, String, String?, () -> Unit) -> Unit,
) {
    var feedback by remember(plan.planId, plan.status) { mutableStateOf("") }
    var inputError by remember(plan.planId, plan.status) { mutableStateOf<String?>(null) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Color(0x0F000000), RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "计划 (${plan.entries.size})",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f),
            )
            plan.kind?.takeIf { it.isNotBlank() }?.let {
                Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            plan.status?.takeIf { it.isNotBlank() }?.let {
                Text(
                    text = " · $it",
                    style = MaterialTheme.typography.labelSmall,
                    color = statusColor(it),
                )
            }
        }
        if (plan.entries.isNotEmpty()) {
            plan.entryLines.forEach { line ->
                Text(text = line, style = MaterialTheme.typography.bodySmall)
            }
        } else if (!plan.markdown.isNullOrBlank()) {
            Text(text = plan.markdown, style = MaterialTheme.typography.bodySmall)
        } else {
            Text(
                text = "（无条目）",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (plan.isPendingProposed) {
            OutlinedTextField(
                value = feedback,
                onValueChange = {
                    feedback = it
                    inputError = null
                },
                placeholder = { Text("拒绝反馈 feedback（reject 可选，≤4000 字符）") },
                modifier = Modifier.fillMaxWidth(),
                enabled = !busy,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = {
                        inputError = null
                        onDecision(plan.planId, "approve", null) { feedback = "" }
                    },
                    enabled = !busy,
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    Text(if (busy) "提交中…" else "批准 (Approve)")
                }
                OutlinedButton(
                    onClick = {
                        val fb = feedback.trim()
                        if (fb.length > 4000) {
                            inputError = "feedback 不能超过 4000 字符"
                        } else {
                            inputError = null
                            onDecision(plan.planId, "reject", fb.takeIf { it.isNotEmpty() }) {
                                feedback = ""
                            }
                        }
                    },
                    enabled = !busy,
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    Text("拒绝 (Reject)")
                }
            }
            Text(
                text = "提交后由 hub 广播 plan.updated{status:\"approved\"|\"rejected\"} 更新状态",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        inputError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        note?.let { Text(it, color = OK_COLOR, style = MaterialTheme.typography.bodySmall) }
    }
}

// ---------------------------------------------------------------------------
// Workflows / background / subagents / errors / notices / compactions
// ---------------------------------------------------------------------------

@Composable
fun WorkflowCard(wf: WorkflowInfo) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(CARD_BG, RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "Workflow: ${wf.displayName}",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f),
            )
            Text(wf.status, style = MaterialTheme.typography.labelSmall, color = statusColor(wf.status))
            if (wf.background == true) {
                Text(" · background", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        wf.jobId?.takeIf { it.isNotBlank() }?.let {
            Text("job $it", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        wf.description?.takeIf { it.isNotBlank() }?.let {
            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        wf.phases.forEach { phase ->
            val title = phase.title.ifBlank { "(untitled)" }
            Text(
                text = "${phase.index}. $title" + (phase.status?.let { " [${it}]" } ?: ""),
                style = MaterialTheme.typography.bodySmall,
            )
            phase.detail?.takeIf { it.isNotBlank() }?.let {
                Text("   $it", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        wf.agents.forEach { agent ->
            val bits = buildList {
                agent.model?.takeIf { it.isNotBlank() }?.let { add(it) }
                agent.tokens?.let { add("$it tok") }
                agent.toolCalls?.let { add("$it tools") }
                agent.durationMs?.let { add("${it}ms") }
                agent.agentId?.takeIf { it.isNotBlank() }?.let { add(it) }
            }
            val label = agent.label.ifBlank { agent.agentId ?: "(agent)" }
            Text(
                text = "${agent.index}. $label" + (agent.state?.let { " [${it}]" } ?: ""),
                style = MaterialTheme.typography.bodySmall,
            )
            if (bits.isNotEmpty()) {
                Text(bits.joinToString(" · "), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            agent.error?.takeIf { it.isNotBlank() }?.let {
                Text("error: $it", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
            }
        }
        wf.error?.takeIf { it.isNotBlank() }?.let {
            Text("error: $it", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        }
        wf.returnValue?.takeIf { it.isNotBlank() }?.let {
            Text("return: ${it.truncate(500)}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
fun BackgroundTaskCard(task: BackgroundTaskInfo) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(CARD_BG, RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = task.displayLabel,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f),
                maxLines = 2,
            )
            Text(task.kind, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(" · ${task.status}", style = MaterialTheme.typography.labelSmall, color = statusColor(task.status))
        }
        val badges = buildList {
            if (task.awaited == true) add("awaited")
            if (task.needsUserAction == true) add("needs user action")
            task.exitCode?.let { add("exit $it") }
        }
        if (badges.isNotEmpty()) {
            Text(
                text = badges.joinToString(" · "),
                style = MaterialTheme.typography.labelSmall,
                color = if (task.needsUserAction == true) BAD_COLOR else WARN_COLOR,
            )
        }
        task.command?.takeIf { it.isNotBlank() }?.let {
            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        task.description?.takeIf { it.isNotBlank() }?.let {
            Text(it.truncate(120), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        task.outputPath?.takeIf { it.isNotBlank() }?.let {
            Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
fun SubagentCard(subagent: SubagentInfo) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(CARD_BG, RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = subagent.displayName,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f),
                maxLines = 2,
            )
            Text(subagent.status, style = MaterialTheme.typography.labelSmall, color = statusColor(subagent.status))
        }
        val meta = buildList {
            subagent.agentType?.takeIf { it.isNotBlank() }?.let { add(it) }
            subagent.model?.takeIf { it.isNotBlank() }?.let { add(it) }
            subagent.parentAgentId?.takeIf { it.isNotBlank() }?.let { add("parent $it") }
            subagent.origin?.takeIf { it.isNotBlank() }?.let { add("origin $it") }
            subagent.tokens?.let { add("$it tok") }
        }
        if (meta.isNotEmpty()) {
            Text(meta.joinToString(" · "), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        subagent.result?.takeIf { it.isNotBlank() }?.let {
            Text(it.truncate(160), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        subagent.error?.takeIf { it.isNotBlank() }?.let {
            Text("error: $it", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
        }
    }
}

@Composable
fun CollapsibleErrorList(errors: List<ErrorInfo>) {
    if (errors.isEmpty()) return
    CollapsibleSection(title = "Errors (${errors.size})") {
        errors.forEach { error ->
            val badge = when {
                error.resolved -> "resolved"
                error.retryable == true -> "retryable"
                else -> "error"
            }
            val header = listOfNotNull(
                badge,
                error.kind.takeIf { it.isNotBlank() },
                error.code?.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            Text(
                text = header,
                style = MaterialTheme.typography.labelSmall,
                color = if (error.resolved) OK_COLOR else BAD_COLOR,
            )
            if (error.message.isNotBlank()) {
                Text(error.message, style = MaterialTheme.typography.bodySmall)
            }
            error.retry?.let { retry ->
                val bits = buildList {
                    add("retry ${retry.attempt ?: "?"}/${retry.maxAttempts ?: "?"}")
                    retry.retryAfterMs?.let { add("after ${it}ms") }
                    retry.message?.takeIf { it.isNotBlank() }?.let { add(it) }
                }
                Text(bits.joinToString(" · "), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
fun CollapsibleNoticeList(notices: List<NoticeInfo>) {
    if (notices.isEmpty()) return
    CollapsibleSection(title = "Notices (${notices.size})") {
        notices.forEach { notice ->
            val severity = notice.severity?.takeIf { it.isNotBlank() } ?: "info"
            val tone = when (severity.lowercase()) {
                "error" -> BAD_COLOR
                "warning", "warn" -> WARN_COLOR
                else -> INFO_COLOR
            }
            Text("$severity${notice.title?.let { " · $it" }.orEmpty()}", style = MaterialTheme.typography.labelSmall, color = tone)
            val body = notice.message?.takeIf { it.isNotBlank() } ?: notice.description
            body?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
    }
}

@Composable
fun CompactionList(compactions: List<CompactionInfo>) {
    if (compactions.isEmpty()) return
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(CARD_BG, RoundedCornerShape(8.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = "Compactions (${compactions.size})",
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.Bold,
        )
        compactions.forEach { compaction ->
            val header = buildList {
                add(compaction.status.ifBlank { "unknown" })
                compaction.trigger?.takeIf { it.isNotBlank() }?.let { add("trigger $it") }
                compaction.tokensBefore?.let { add("tokens $it → ${compaction.tokensAfter ?: "-"}") }
            }.joinToString(" · ")
            Text(header, style = MaterialTheme.typography.labelSmall, color = statusColor(compaction.status))
            compaction.summary?.takeIf { it.isNotBlank() }?.let {
                Text(it.truncate(160), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            compaction.error?.takeIf { it.isNotBlank() }?.let {
                Text("error: $it", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
            }
        }
    }
}

@Composable
private fun CollapsibleSection(title: String, content: @Composable () -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(CARD_BG, RoundedCornerShape(8.dp))
            .padding(10.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable { expanded = !expanded },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = if (expanded) "收起" else "展开",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.primary,
            )
        }
        if (expanded) {
            Spacer(Modifier.height(4.dp))
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) { content() }
        }
    }
}

private fun statusColor(status: String): Color = when (status.lowercase()) {
    "completed", "succeeded", "done", "approved", "resolved" -> OK_COLOR
    "failed", "blocked", "lost", "error", "rejected" -> BAD_COLOR
    "running", "in_progress", "pending", "awaiting_approval", "monitoring", "waiting", "proposed" -> WARN_COLOR
    else -> Color(0xFF757575)
}

private fun String.truncate(limit: Int): String = if (length <= limit) this else take(limit) + "…"
