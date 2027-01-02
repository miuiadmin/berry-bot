import type { ModelCallAuditResponse, ModelCatalogStatusResponse } from '@berry/protocol/modelCatalog'
import type { AddModelCatalogModelRequest, UpdateModelCatalogSourceRequest } from '@berry/protocol/modelCatalog'
import { ApiClientMessages } from './clientMessages'

export class ApiClientCatalog extends ApiClientMessages {
    async getModelCatalog(options?: { signal?: AbortSignal }): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus('GET', '/api/v1/model-catalog', options)
        }
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog', options)
    }

    /**
     * The hub's record of the calls that went through its entry for one machine, newest first: the
     * calls its sessions asked for and the ones it made for other machines. Never a key, a token,
     * or anything that was said.
     */
    async getModelCatalogCalls(machineId: string, options?: { signal?: AbortSignal }): Promise<ModelCallAuditResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreV1Request<ModelCallAuditResponse>('GET', '/api/v1/model-catalog/calls', {
                query: { machineId },
                ...(options?.signal ? { signal: options.signal } : {})
            })
        }
        return await this.request<ModelCallAuditResponse>(
            `/api/model-catalog/calls?machineId=${encodeURIComponent(machineId)}`,
            options
        )
    }

    async updateModelCatalogSource(
        sourceId: string,
        payload: UpdateModelCatalogSourceRequest
    ): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus(
                'PATCH',
                `/api/v1/model-catalog/sources/${encodeURIComponent(sourceId)}`,
                { body: payload }
            )
        }
        return await this.request<ModelCatalogStatusResponse>(
            `/api/model-catalog/sources/${encodeURIComponent(sourceId)}`,
            {
                method: 'PATCH',
                body: JSON.stringify(payload),
            }
        )
    }

    async addModelCatalogModel(payload: AddModelCatalogModelRequest): Promise<ModelCatalogStatusResponse> {
        if (this.usesNativeCoreRoutes()) {
            return await this.coreCatalogStatus('POST', '/api/v1/model-catalog/models', { body: payload })
        }
        return await this.request<ModelCatalogStatusResponse>('/api/model-catalog/models', {
            method: 'POST',
            body: JSON.stringify(payload),
        })
    }

}
