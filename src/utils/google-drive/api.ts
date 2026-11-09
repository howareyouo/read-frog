import { z } from "zod"
import { logger } from "../logger"
import { clearAccessToken, getValidAccessToken } from "./auth"

const GOOGLE_DRIVE_API_BASE = "https://www.googleapis.com/drive/v3"
const GOOGLE_DRIVE_UPLOAD_API_BASE = "https://www.googleapis.com/upload/drive/v3"

const googleDriveFileSchema = z.object({
  id: z.string(),
  name: z.string(),
  mimeType: z.string(),
  modifiedTime: z.string(),
  size: z.string().optional(),
})

const googleDriveFileListResponseSchema = z.object({
  files: z.array(googleDriveFileSchema),
  nextPageToken: z.string().optional(),
})

export type GoogleDriveFile = z.infer<typeof googleDriveFileSchema>

async function authorizedFetch(
  url: string,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const accessToken = await getValidAccessToken()
  const response = await fetch(url, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${accessToken}` },
  })
  if (response.status === 401) await clearAccessToken()
  return response
}

function parseOrThrow<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data)
  if (!result.success) {
    throw new Error(`Invalid response from Google Drive API: ${result.error.message}`)
  }
  return result.data
}

/**
 * Search for file in Google Drive appDataFolder
 */
export async function findFileInAppData(fileName: string): Promise<GoogleDriveFile | null> {
  try {
    const url = new URL(`${GOOGLE_DRIVE_API_BASE}/files`)
    url.searchParams.set("spaces", "appDataFolder")
    url.searchParams.set("q", `name='${fileName}'`)
    url.searchParams.set("fields", "files(id, name, mimeType, modifiedTime, size)")

    const response = await authorizedFetch(url.toString())
    if (!response.ok) {
      throw new Error(`Failed to search file: ${response.statusText}`)
    }

    const result = parseOrThrow(googleDriveFileListResponseSchema, await response.json())

    return result.files[0] ?? null
  } catch (error) {
    logger.error("Failed to find file in appData", error)
    throw error
  }
}

export async function downloadFile(fileId: string): Promise<string> {
  try {
    const response = await authorizedFetch(`${GOOGLE_DRIVE_API_BASE}/files/${fileId}?alt=media`)

    if (!response.ok) {
      throw new Error(`Failed to download file: ${response.statusText}`)
    }

    return await response.text()
  } catch (error) {
    logger.error("Failed to download file", error)
    throw error
  }
}

/**
 * Upload or update file in Google Drive appDataFolder
 */
export async function uploadFile(
  fileName: string,
  content: string,
  fileId?: string,
): Promise<GoogleDriveFile> {
  try {
    const metadata = {
      name: fileName,
      mimeType: "application/json",
      ...(!fileId && { parents: ["appDataFolder"] }),
    }

    const boundary = "-------314159265358979323846"
    const delimiter = `\r\n--${boundary}\r\n`
    const closeDelimiter = `\r\n--${boundary}--`

    const multipartRequestBody = `${delimiter}Content-Type: application/json\r\n\r\n${JSON.stringify(
      metadata,
    )}${delimiter}Content-Type: application/json\r\n\r\n${content}${closeDelimiter}`

    const method = fileId ? "PATCH" : "POST"
    const url = fileId
      ? `${GOOGLE_DRIVE_UPLOAD_API_BASE}/files/${fileId}?uploadType=multipart&fields=id,name,mimeType,modifiedTime,size`
      : `${GOOGLE_DRIVE_UPLOAD_API_BASE}/files?uploadType=multipart&fields=id,name,mimeType,modifiedTime,size`

    const response = await authorizedFetch(url, {
      method,
      headers: {
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: multipartRequestBody,
    })

    if (!response.ok) {
      const errorText = await response.text()
      throw new Error(`Failed to upload file: ${response.statusText}, ${errorText}`)
    }

    return parseOrThrow(googleDriveFileSchema, await response.json())
  } catch (error) {
    logger.error("Failed to upload file", error)
    throw error
  }
}
