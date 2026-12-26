package app.berry.next.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import app.berry.next.MachineInfo

/**
 * 新建会话弹窗：选机器（默认在线优先）+ agent（默认 claude）+ 可选
 * model / cwd / tag。提交调 `BerryCoreClient.createSessionJson`
 * （`POST /api/v1/sessions`），成功后由 model 关闭弹窗并打开新会话。
 */
@Composable
fun NewSessionDialog(
    machines: List<MachineInfo>,
    machinesLoading: Boolean,
    machinesError: String?,
    busy: Boolean,
    error: String?,
    onDismiss: () -> Unit,
    onRefreshMachines: () -> Unit,
    onCreate: (machineId: String, agent: String, cwd: String?, tag: String?, model: String?) -> Unit,
) {
    var selectedMachineId by remember { mutableStateOf("") }
    var agent by remember { mutableStateOf("claude") }
    var model by remember { mutableStateOf("") }
    var cwd by remember { mutableStateOf("") }
    var tag by remember { mutableStateOf("") }
    var machineMenuExpanded by remember { mutableStateOf(false) }

    // Default to the first online machine; keep a still-valid manual pick.
    LaunchedEffect(machines) {
        if (selectedMachineId.isBlank() || machines.none { it.id == selectedMachineId }) {
            selectedMachineId =
                (machines.firstOrNull { it.isOnline } ?: machines.firstOrNull())?.id.orEmpty()
        }
    }

    val selected = machines.firstOrNull { it.id == selectedMachineId }
    val canCreate = !busy && selectedMachineId.isNotBlank() && agent.trim().isNotEmpty()

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("新建会话") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "机器（默认选在线）",
                        style = MaterialTheme.typography.labelMedium,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = onRefreshMachines, enabled = !machinesLoading && !busy) {
                        Text(if (machinesLoading) "刷新中…" else "刷新机器")
                    }
                }
                Box {
                    OutlinedButton(
                        onClick = { machineMenuExpanded = true },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    ) {
                        Text(
                            text = selected?.dropdownLabel
                                ?: if (machinesLoading) "加载机器…" else "（未选择机器）",
                            maxLines = 1,
                        )
                    }
                    DropdownMenu(
                        expanded = machineMenuExpanded,
                        onDismissRequest = { machineMenuExpanded = false },
                    ) {
                        if (machines.isEmpty()) {
                            DropdownMenuItem(
                                text = { Text("暂无机器，先点「刷新机器」") },
                                onClick = { machineMenuExpanded = false },
                            )
                        }
                        machines.forEach { machine ->
                            DropdownMenuItem(
                                text = { Text(machine.dropdownLabel) },
                                onClick = {
                                    selectedMachineId = machine.id
                                    machineMenuExpanded = false
                                },
                            )
                        }
                    }
                }
                machinesError?.let { message ->
                    Text(
                        text = "机器列表失败: $message",
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                OutlinedTextField(
                    value = agent,
                    onValueChange = { agent = it },
                    label = { Text("Agent（默认 claude，如 codex）") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = model,
                    onValueChange = { model = it },
                    label = { Text("模型 model（可选，如 glm-5.4）") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = cwd,
                    onValueChange = { cwd = it },
                    label = { Text("工作目录 cwd（可选）") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = tag,
                    onValueChange = { tag = it },
                    label = { Text("标签 tag（可选）") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                error?.let { message ->
                    Text(
                        text = message,
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    onCreate(
                        selectedMachineId,
                        agent.trim(),
                        cwd.trim().ifEmpty { null },
                        tag.trim().ifEmpty { null },
                        model.trim().ifEmpty { null },
                    )
                },
                enabled = canCreate,
            ) {
                Text(if (busy) "创建中…" else "创建并打开")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !busy) { Text("取消") }
        },
    )
}
