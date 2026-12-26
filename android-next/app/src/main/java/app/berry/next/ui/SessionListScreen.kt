package app.berry.next.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import app.berry.next.BerryUiState
import app.berry.next.SessionSummary

/** 会话列表：连接状态 + 机器/新建会话 + GET /api/v1/sessions 拉到的会话（核心 listSessionsJson）。 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionListScreen(
    state: BerryUiState,
    onRefresh: () -> Unit,
    onOpenSession: (String) -> Unit,
    onSignOut: () -> Unit,
    onRefreshMachines: () -> Unit = {},
    onNewSession: () -> Unit = {},
    onDismissNewSession: () -> Unit = {},
    onCreateSession: (machineId: String, agent: String, cwd: String?, tag: String?, model: String?) -> Unit =
        { _, _, _, _, _ -> },
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Berry · 会话") },
                actions = {
                    TextButton(onClick = onRefresh) { Text("刷新") }
                    TextButton(onClick = onSignOut) { Text("退出") }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val statusColor = when (state.connectionStatus) {
                    "已连接" -> Color(0xFF2E7D32)
                    "已断开" -> Color(0xFFEF6C00)
                    "连接中…" -> Color(0xFFF9A825)
                    else -> Color.Gray
                }
                Surface(modifier = Modifier.size(8.dp), shape = CircleShape, color = statusColor) {}
                Text(state.connectionStatus, style = MaterialTheme.typography.bodyMedium)
                Spacer(Modifier.weight(1f))
                state.hubVersion?.let { version ->
                    Text(
                        text = version,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Button(onClick = onNewSession) { Text("新建会话") }
                OutlinedButton(onClick = onRefreshMachines, enabled = !state.machinesLoading) {
                    Text(if (state.machinesLoading) "刷新机器…" else "刷新机器")
                }
                Spacer(Modifier.weight(1f))
                val onlineCount = state.machines.count { it.isOnline }
                Text(
                    text = if (state.machines.isEmpty()) {
                        "无机器"
                    } else {
                        "机器 $onlineCount/${state.machines.size} 在线"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            state.machinesError?.let { error ->
                Text(
                    text = "机器列表失败: $error",
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 2.dp),
                )
            }

            state.connectionError?.let { error ->
                Text(
                    text = error,
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
            }
            state.actionError?.let { error ->
                Text(
                    text = error,
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                )
            }

            when {
                state.sessionsLoading && state.sessions.isEmpty() -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(24.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator()
                    }
                }

                state.sessions.isEmpty() -> {
                    Text(
                        text = "暂无会话",
                        modifier = Modifier.padding(16.dp),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                else -> {
                    LazyColumn(modifier = Modifier.fillMaxSize()) {
                        items(state.sessions, key = { it.id }) { session ->
                            SessionRow(session = session, onClick = { onOpenSession(session.id) })
                            HorizontalDivider()
                        }
                    }
                }
            }
        }
    }

    if (state.newSessionVisible) {
        NewSessionDialog(
            machines = state.machines,
            machinesLoading = state.machinesLoading,
            machinesError = state.machinesError,
            busy = state.newSessionBusy,
            error = state.newSessionError,
            onDismiss = onDismissNewSession,
            onRefreshMachines = onRefreshMachines,
            onCreate = onCreateSession,
        )
    }
}

@Composable
private fun SessionRow(session: SessionSummary, onClick: () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = session.displayTitle,
            style = MaterialTheme.typography.bodyLarge,
            maxLines = 2,
        )
        session.subtitle?.let { subtitle ->
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text(
            text = session.id,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
        )
    }
}
