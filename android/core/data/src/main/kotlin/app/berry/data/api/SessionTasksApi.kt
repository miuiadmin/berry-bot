package app.berry.data.api

import app.berry.protocol.wire.CreateSessionTaskRequest
import app.berry.protocol.wire.SessionTaskDeleteResponse
import app.berry.protocol.wire.SessionTaskListResponse
import app.berry.protocol.wire.SessionTaskResponse
import app.berry.protocol.wire.SessionTaskRunListResponse
import app.berry.protocol.wire.UpdateSessionTaskRequest

/**
 * The session tasks surface of the hub (`/api/sessions/:id/tasks…`, the web
 * `ApiClient`'s `listSessionTasks` … `runSessionTask`), apart from
 * [ChatSessionApi] so that the chat's fakes need none of it: only
 * [app.berry.data.store.SessionTaskStore] talks to it.
 */
interface SessionTasksApi {
    /** `GET /api/sessions/:id/tasks`. A hub without the task routes answers 404 ([ApiError]). */
    suspend fun listSessionTasks(sessionId: String): SessionTaskListResponse

    /** `POST /api/sessions/:id/tasks` — makes a task; the answer is the task. */
    suspend fun createSessionTask(sessionId: String, request: CreateSessionTaskRequest): SessionTaskResponse

    /** `PATCH /api/sessions/:id/tasks/:taskId` — pause or resume a task, or change what it sends and how often. */
    
    suspend fun updateSessionTask(sessionId: String, taskId: String, request: UpdateSessionTaskRequest): SessionTaskResponse

    /** Sends the task's next prompt now. The hub answers 409 `prompt_pending` while one of its prompts waits. */
    suspend fun runSessionTaskNow(sessionId: String, taskId: String): SessionTaskResponse

    /** `DELETE /api/sessions/:id/tasks/:taskId` — what became of a prompt the task had out is in the answer. */
    suspend fun deleteSessionTask(sessionId: String, taskId: String): SessionTaskDeleteResponse

    /** `GET /api/sessions/:id/tasks/history?limit=` — the newest runs of the session's tasks first (50 at the most, 200 on the wire). */
    suspend fun listSessionTaskRuns(sessionId: String, limit: Int? = null): SessionTaskRunListResponse
}
