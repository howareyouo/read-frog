import { dequal } from "dequal"
import { storage } from "#imports"
import type { ConfigBackup, ConfigBackupMetadata, ConfigBackupWithMetadata } from "@/types/backup"
import type { Config } from "@/types/config/config"
import { BACKUP_ID_PREFIX, MAX_BACKUPS_COUNT } from "@/utils/constants/backup"
import { CONFIG_SCHEMA_VERSION } from "@/utils/constants/config"
import { getRandomUUID } from "@/utils/crypto-polyfill"
import { logger } from "@/utils/logger"

const BACKUP_IDS_STORAGE_KEY = "local:backup_ids"

/**
 * Generate a unique ID for a backup based on timestamp
 */
function generateBackupId(timestamp: number): string {
  const uuid = getRandomUUID()
  return `${BACKUP_ID_PREFIX}_${timestamp}_${uuid}`
}

/**
 * Get all backups sorted by timestamp (newest first)
 */
export async function getAllBackupsWithMetadata(): Promise<Array<ConfigBackupWithMetadata>> {
  const backupIds = (await storage.getItem<string[]>(BACKUP_IDS_STORAGE_KEY)) ?? []

  const backups: Array<ConfigBackupWithMetadata> = []

  for (const id of backupIds) {
    const backup = await storage.getItem<ConfigBackup>(`local:${id}`)
    const metadata = await storage.getMeta<ConfigBackupMetadata>(`local:${id}`)

    if (backup && metadata) {
      backups.push({ ...backup, metadata, id })
    }
  }

  // Sort by timestamp descending (newest first)
  return backups.sort((a, b) => b.metadata.createdAt - a.metadata.createdAt)
}

/**
 * Check if config is the same as the latest backup
 */
export async function isSameAsLatestBackup(
  config: Config,
  configSchemaVersion: number,
): Promise<boolean> {
  const backupsWithMetadata = await getAllBackupsWithMetadata()
  const latestBackup = backupsWithMetadata[0]

  // Compare schema version
  if (!latestBackup || latestBackup.schemaVersion !== configSchemaVersion) {
    return false
  }

  return dequal(latestBackup.config, config)
}

/**
 * Add a new backup to storage
 * Automatically removes oldest backup if limit is exceeded
 * Skips backup if config is identical to the latest backup
 */
export async function addBackup(config: Config, extensionVersion: string): Promise<void> {
  try {
    const timestamp = Date.now()
    const backupId = generateBackupId(timestamp)

    const backup: ConfigBackup = {
      schemaVersion: CONFIG_SCHEMA_VERSION,
      config,
    }

    // Get current backup IDs
    const backupIds = (await storage.getItem<string[]>(BACKUP_IDS_STORAGE_KEY)) ?? []

    // Add new backup ID to the beginning
    backupIds.unshift(backupId)

    // If we exceed max backups, remove the oldest ones
    if (backupIds.length > MAX_BACKUPS_COUNT) {
      const removedIds = backupIds.splice(MAX_BACKUPS_COUNT)

      // Remove the old backup items from storage
      await storage.removeItems(
        removedIds.map((id) => ({ key: `local:${id}` as const, options: { removeMeta: true } })),
      )
    }

    // Save the backup with metadata
    await storage.setItem(`local:${backupId}`, backup)
    await storage.setMeta(`local:${backupId}`, { createdAt: timestamp, extensionVersion })

    // Update backup IDs list
    await storage.setItem(BACKUP_IDS_STORAGE_KEY, backupIds)

    logger.info("Backup created:", backupId)
  } catch (error) {
    logger.error("Error adding backup:", error)
    throw error
  }
}

/**
 * Remove a specific backup by timestamp
 */
export async function removeBackup(backupId: string): Promise<void> {
  try {
    const backupIds = (await storage.getItem<string[]>(BACKUP_IDS_STORAGE_KEY)) ?? []

    const updatedIds = backupIds.filter((id: string) => id !== backupId)
    await storage.setItem(BACKUP_IDS_STORAGE_KEY, updatedIds)
    await storage.removeItem(`local:${backupId}`, { removeMeta: true })

    logger.info("Backup removed:", backupId)
  } catch (error) {
    logger.error("Error removing backup:", error)
    throw error
  }
}
