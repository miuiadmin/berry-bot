/**
 * Add files picked from the OS picker to the composer one by one. A single bad
 * file must not drop the rest of the batch, so each failure is logged and the
 * other uploads continue.
 */
export async function addSelectedAttachments(
    addAttachment: (file: File) => Promise<void>,
    files: readonly File[],
): Promise<void> {
    await Promise.all(files.map(async (file) => {
        try {
            await addAttachment(file)
        } catch (error) {
            console.error('Error adding selected attachment:', error)
        }
    }))
}
