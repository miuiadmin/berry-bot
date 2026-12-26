package app.berry.next.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import app.berry.next.BerryUiState
import app.berry.next.ChatMessage
import app.berry.next.PermissionRequest
import app.berry.next.QuestionRequest
import app.berry.next.StreamChunk
import app.berry.next.ToolCall

/**
 * 聊天页：全部内容来自 Rust core 的 SessionView JSON（`sessionViewJson(sessionId)`）：
 * messages（已定型时间线，含 thinking）/ streams（流式中）/ tools（工具卡）/
 * pendingPermissions（授权按钮）/ questions（提问卡片）/ goal / plan / usage。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    state: BerryUiState,
    onBack: () -> Unit,
    onSend: (String) -> Unit,
    onCancelTurn: () -> Unit,
    onRespondPermission: (String, String) -> Unit,
    onAnswerQuestion: (String, String) -> Unit,
    onDeclineQuestion: (String) -> Unit,
    onApplyMode: (String?, String?) -> Unit,
    onGoalCommand: (String, String?, Long?, () -> Unit) -> Unit,
    onRespondPlan: (String, String, String?, () -> Unit) -> Unit,
) {
    var draft by remember { mutableStateOf("") }
    var showModeDialog by remember { mutableStateOf(false) }
    val view = state.currentView
    val listState = rememberLazyListState()

    val activeSessionId = state.currentSessionId ?: view?.sessionId
    val sessionSummary = state.sessions.firstOrNull { it.id == activeSessionId }
    val currentPermission = view?.mode?.permissionMode ?: sessionSummary?.permissionMode
    val currentInteraction = view?.mode?.interactionMode ?: sessionSummary?.interactionMode

    LaunchedEffect(view?.messages?.size, view?.streams?.lastOrNull()?.text, view?.tools?.size) {
        val count = listState.layoutInfo.totalItemsCount
        if (count > 0) listState.animateScrollToItem(count - 1)
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        text = view?.title ?: state.currentSessionId ?: "会话",
                        maxLines = 1,
                    )
                },
                navigationIcon = {
                    TextButton(onClick = onBack) { Text("会话") }
                },
            )
        },
        bottomBar = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .imePadding()
                    .navigationBarsPadding()
                    .background(MaterialTheme.colorScheme.surface),
            ) {
                state.actionError?.let { error ->
                    Text(
                        text = error,
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 2.dp),
                    )
                }
                view?.pendingPermissions?.forEach { permission ->
                    PermissionCard(permission = permission, onRespond = onRespondPermission)
                }
                view?.questions?.forEach { question ->
                    QuestionCard(
                        question = question,
                        onSubmit = onAnswerQuestion,
                        onDecline = onDeclineQuestion,
                    )
                }
                HorizontalDivider()
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.Bottom,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    OutlinedTextField(
                        value = draft,
                        onValueChange = { draft = it },
                        placeholder = { Text("输入消息…") },
                        modifier = Modifier.weight(1f),
                        maxLines = 5,
                    )
                    if (view?.isTurnActive == true) {
                        OutlinedButton(onClick = onCancelTurn) { Text("停止") }
                    }
                    Button(
                        onClick = {
                            val text = draft
                            draft = ""
                            onSend(text)
                        },
                        enabled = draft.isNotBlank() && !state.sending && state.currentSessionId != null,
                    ) {
                        Text("发送")
                    }
                }
            }
        },
    ) { padding ->
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(horizontal = 12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            contentPadding = PaddingValues(vertical = 8.dp),
        ) {
            if (view == null) {
                item { Text("正在加载会话…", color = MaterialTheme.colorScheme.onSurfaceVariant) }
            } else {
                // Mode status + editor dialog entry.
                item(key = "mode") {
                    ModeStatusCard(
                        permissionMode = currentPermission,
                        interactionMode = currentInteraction,
                        busy = state.modeBusy,
                        error = state.modeError,
                        note = state.modeNote,
                        onEdit = { showModeDialog = true },
                    )
                }
                // Goal banner + set/show/pause/resume/clear controls + history.
                item(key = "goal") {
                    GoalSection(
                        sessionId = view.sessionId.ifBlank { activeSessionId.orEmpty() },
                        goal = view.goal,
                        commands = view.goalCommands,
                        busy = state.goalBusy,
                        error = state.goalError,
                        note = state.goalNote,
                        onCommand = onGoalCommand,
                    )
                }
                // Plan card + approve/reject controls for proposed_plan.
                view.plan?.let { plan ->
                    item(key = "plan-${plan.planId}") {
                        PlanSection(
                            plan = plan,
                            busy = state.planBusy,
                            error = state.planError,
                            note = state.planNote,
                            onDecision = onRespondPlan,
                        )
                    }
                }
                if (view.workflows.isNotEmpty()) {
                    item(key = "workflows-header") { SectionLabel("Workflows (${view.workflows.size})") }
                    items(view.workflows) { workflow -> WorkflowCard(workflow) }
                }
                if (view.background.isNotEmpty()) {
                    item(key = "background-header") { SectionLabel("Background (${view.background.size})") }
                    items(view.background) { task -> BackgroundTaskCard(task) }
                }
                if (view.subagents.isNotEmpty()) {
                    item(key = "subagents-header") { SectionLabel("Subagents (${view.subagents.size})") }
                    items(view.subagents) { subagent -> SubagentCard(subagent) }
                }
                if (view.errors.isNotEmpty()) {
                    item(key = "errors") { CollapsibleErrorList(view.errors) }
                }
                if (view.notices.isNotEmpty()) {
                    item(key = "notices") { CollapsibleNoticeList(view.notices) }
                }
                if (view.compactions.isNotEmpty()) {
                    item(key = "compactions") { CompactionList(view.compactions) }
                }
                items(view.messages) { message -> MessageBubble(message) }
                items(view.streams, key = { "s-${it.streamId}" }) { stream -> StreamBubble(stream) }
                if (view.tools.isNotEmpty()) {
                    item {
                        Text(
                            text = "工具调用 (${view.tools.size})",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    items(view.tools, key = { "t-${it.callId}" }) { tool -> ToolCard(tool) }
                }
                view.usageLine?.let { usage ->
                    item {
                        Text(
                            text = "用量 · $usage",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                if (view.needsResync) {
                    item {
                        Text(
                            text = "需要重新同步（${view.resyncReason ?: "snapshot_required"}）…",
                            color = Color(0xFFEF6C00),
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
        }
    }

    if (showModeDialog) {
        ModeDialog(
            initialPermission = currentPermission,
            initialInteraction = currentInteraction,
            onDismiss = { showModeDialog = false },
            onApply = { permission, interaction ->
                showModeDialog = false
                onApplyMode(permission, interaction)
            },
        )
    }
}

@Composable
private fun SectionLabel(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun MessageBubble(message: ChatMessage) {
    if (message.text.isEmpty()) return
    val isUser = message.role == "user"
    val isThinking = message.kind == "thinking"
    val bubbleColor = when {
        isThinking -> Color(0x14000000)
        isUser -> Color(0x332196F3)
        else -> Color(0x1F000000)
    }
    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
    ) {
        Text(
            text = when {
                isThinking -> "思考"
                isUser -> "你"
                message.role == "system" -> "系统"
                else -> "助手"
            },
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            text = message.text,
            style = if (isThinking) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
            color = if (isThinking) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
            modifier = Modifier
                .background(bubbleColor, RoundedCornerShape(10.dp))
                .padding(10.dp),
        )
    }
}

@Composable
private fun StreamBubble(stream: StreamChunk) {
    if (stream.text.isEmpty()) return
    val reasoning = stream.kind == "reasoning" || stream.kind == "thinking"
    Column(modifier = Modifier.fillMaxWidth()) {
        Text(
            text = if (reasoning) "思考中…" else "流式输出中…",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Text(
            text = stream.text + " ▍",
            style = if (reasoning) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
            color = if (reasoning) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
            modifier = Modifier
                .background(Color(0x0F2196F3), RoundedCornerShape(10.dp))
                .padding(10.dp),
        )
    }
}

@Composable
private fun ToolCard(tool: ToolCall) {
    val statusColor = when (tool.status) {
        "completed" -> Color(0xFF2E7D32)
        "failed" -> Color(0xFFC62828)
        "in_progress", "pending", "awaiting_approval" -> Color(0xFFEF6C00)
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(Color(0x0F000000), RoundedCornerShape(10.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = tool.title,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.Bold,
                maxLines = 2,
                modifier = Modifier.weight(1f),
            )
            Text(text = tool.status, style = MaterialTheme.typography.labelSmall, color = statusColor)
        }
        tool.input?.let { input ->
            Text(
                text = "入参: $input",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 4,
            )
        }
        tool.output?.let { output ->
            Text(
                text = "结果: $output",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 6,
            )
        }
        tool.error?.let { error ->
            if (error.isNotBlank()) {
                Text(
                    text = "错误: $error",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                    maxLines = 3,
                )
            }
        }
    }
}

@Composable
private fun PermissionCard(permission: PermissionRequest, onRespond: (String, String) -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 4.dp)
            .background(Color(0xFFFFF3E0), RoundedCornerShape(10.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = "需要授权 · ${permission.title}",
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.Bold,
        )
        permission.description?.let { description ->
            Text(
                text = description,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        permission.input?.let { input ->
            Text(
                text = input,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 3,
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            permission.options.forEach { option ->
                Button(
                    onClick = { onRespond(permission.requestId, option.optionId) },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = if (option.isAllow) Color(0xFF2E7D32) else Color(0xFFC62828),
                    ),
                ) {
                    Text(option.displayName)
                }
            }
        }
    }
}

@Composable
private fun QuestionCard(
    question: QuestionRequest,
    onSubmit: (String, String) -> Unit,
    onDecline: (String) -> Unit,
) {
    var answer by remember(question.requestId) { mutableStateOf("") }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 4.dp)
            .background(Color(0xFFE3F2FD), RoundedCornerShape(10.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = "需要回答 · ${question.prompt}",
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.Bold,
        )
        question.toolCallId?.let { toolCallId ->
            Text(
                text = "toolCallId: $toolCallId",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        OutlinedTextField(
            value = answer,
            onValueChange = { answer = it },
            placeholder = { Text("输入回答") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                onClick = { onSubmit(question.requestId, answer) },
                enabled = answer.isNotBlank(),
            ) {
                Text("提交回答")
            }
            OutlinedButton(onClick = { onDecline(question.requestId) }) { Text("拒绝") }
        }
    }
}
