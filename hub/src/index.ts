import { createConfiguration } from './configuration'
import { waitForWritableDatabase } from './store/databaseOpen'
import { startHub } from './startHub'

async function main() {
    // Nothing of the hub is started while another process — a maintenance job — holds its database: the start waits for
    // it here (store/databaseOpen.ts), where nothing is half up. A configuration that cannot be read is startHub's to say.
    try {
        const configuration = await createConfiguration()
        await waitForWritableDatabase(configuration.dbPath)
    } catch {
        // Said by startHub, with the file and the step.
    }
    const hub = await startHub()

    const shutdown = async () => {
        console.log('\nShutting down...')
        await hub.stop()
        process.exit(0)
    }

    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)

    // Keep process running
    await new Promise(() => {})
}

main().catch((error) => {
    console.error('Fatal error:', error)
    process.exit(1)
})
