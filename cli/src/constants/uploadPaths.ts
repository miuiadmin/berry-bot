import { join } from 'path'
import { tmpdir } from 'os'

export const BERRY_BLOBS_DIR_NAME = 'berry-blobs'

export function getBerryBlobsDir(): string {
    return join(tmpdir(), BERRY_BLOBS_DIR_NAME)
}
