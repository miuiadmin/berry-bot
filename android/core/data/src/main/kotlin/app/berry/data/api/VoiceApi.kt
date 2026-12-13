package app.berry.data.api

import app.berry.protocol.wire.GeminiTokenResponse
import app.berry.protocol.wire.QwenTokenResponse
import app.berry.protocol.wire.TranscriptionCredentialStatus
import app.berry.protocol.wire.TranscriptionCredentialsUpdate
import app.berry.protocol.wire.VoiceBackendResponse
import app.berry.protocol.wire.VoiceTokenResponse
import app.berry.protocol.wire.VoicesResponse

/** REST surface for the `/api/voice` endpoints (`BerryApi` implements this). */
interface VoiceApi {
    suspend fun getVoiceBackend(): VoiceBackendResponse
    suspend fun getVoices(): VoicesResponse
    suspend fun getTranscriptionCredentials(): TranscriptionCredentialStatus
    suspend fun updateTranscriptionCredentials(update: TranscriptionCredentialsUpdate): TranscriptionCredentialStatus
    suspend fun postVoiceToken(agentId: String? = null): VoiceTokenResponse
    suspend fun postQwenToken(): QwenTokenResponse
    suspend fun postGeminiToken(): GeminiTokenResponse
}
