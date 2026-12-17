import * as fs from 'fs';
import * as path from 'path';
import { R2StorageService } from '../storage/r2-storage.service';

export const HOMEWORK_META_LOG_LEVEL = 'HOMEWORK_ATTACHMENT';
export const MAX_HOMEWORK_ATTACHMENTS = 10;

export interface HomeworkAttachmentRecord {
  id: string;
  fileName: string;
  originalName: string;
  mimeType: string;
  size: number;
  kind: 'image' | 'pdf';
  key: string;
  thumbnailKey?: string | null;
  uploadedByUserId?: string;
  uploadedAt: string;
}

export interface HomeworkAttachmentView extends HomeworkAttachmentRecord {
  url: string | null;
  thumbnailUrl: string | null;
}

interface ParsedHomeworkMeta {
  schoolId: string;
  homeworkId: string;
  attachments: HomeworkAttachmentRecord[];
}

export function buildHomeworkMetaPrefix(
  schoolId: string,
  homeworkId: string,
): string {
  return `[HOMEWORK_META|${schoolId}|${homeworkId}]|`;
}

export function parseHomeworkMetaLog(
  message: string,
): ParsedHomeworkMeta | null {
  if (!message || !message.startsWith('[HOMEWORK_META|')) {
    return null;
  }
  const splitIdx = message.indexOf(']|');
  if (splitIdx < 0) {
    return null;
  }
  const headerParts = message.slice('[HOMEWORK_META|'.length, splitIdx).split('|');
  if (headerParts.length < 2) {
    return null;
  }
  const [schoolId, homeworkId] = headerParts;
  try {
    const parsed = JSON.parse(message.slice(splitIdx + 2));
    const attachments = Array.isArray(parsed?.attachments)
      ? (parsed.attachments as HomeworkAttachmentRecord[])
      : [];
    return {
      schoolId: parsed?.schoolId || schoolId,
      homeworkId: parsed?.homeworkId || homeworkId,
      attachments,
    };
  } catch {
    return null;
  }
}

function toPublicLocalUploadPath(rawKey?: string | null): string | null {
  if (!rawKey) return null;
  const cleaned = String(rawKey).replace(/\\/g, '/').replace(/^\/+/, '');
  return `/${cleaned}`;
}

export async function resolveHomeworkAttachmentView(
  att: HomeworkAttachmentRecord,
  r2Storage?: R2StorageService,
  options: { inline?: boolean } = {},
): Promise<HomeworkAttachmentView> {
  const inline = options.inline !== false;
  let url: string | null = null;
  let thumbnailUrl: string | null = null;

  if (r2Storage?.isEnabled() && r2Storage.isStructuredObjectKey(att.key)) {
    url = await r2Storage.resolveAccessibleUrl(att.key, {
      inline,
      contentType: att.mimeType,
      fileName: att.originalName || att.fileName,
    });
    if (
      att.thumbnailKey &&
      r2Storage.isStructuredObjectKey(att.thumbnailKey)
    ) {
      thumbnailUrl = await r2Storage.resolveAccessibleUrl(att.thumbnailKey, {
        inline: true,
        contentType: 'image/webp',
      });
    } else if (att.kind === 'image' && url) {
      thumbnailUrl = `/uploads/thumbnail?src=${encodeURIComponent(att.key)}&w=240&h=240`;
    }
  } else {
    url = toPublicLocalUploadPath(att.key);
    if (att.thumbnailKey) {
      thumbnailUrl = toPublicLocalUploadPath(att.thumbnailKey);
    } else if (att.kind === 'image' && url) {
      thumbnailUrl = `/uploads/thumbnail?src=${encodeURIComponent(url)}&w=240&h=240`;
    }
  }

  return {
    ...att,
    url,
    thumbnailUrl,
  };
}

export async function loadRawHomeworkAttachmentsMap(
  prisma: any,
  homeworkIds: string[],
): Promise<Map<string, { schoolId: string; attachments: HomeworkAttachmentRecord[] }>> {
  const map = new Map<
    string,
    { schoolId: string; attachments: HomeworkAttachmentRecord[] }
  >();
  if (
    !Array.isArray(homeworkIds) ||
    homeworkIds.length === 0 ||
    typeof prisma?.systemLog?.findMany !== 'function'
  ) {
    return map;
  }

  const uniqueIds = Array.from(new Set(homeworkIds.filter(Boolean)));
  if (uniqueIds.length === 0) {
    return map;
  }

  const logs = await prisma.systemLog.findMany({
    where: {
      level: HOMEWORK_META_LOG_LEVEL,
      OR: uniqueIds.map((id) => ({
        message: { contains: `|${id}]|` },
      })),
    },
    orderBy: { createdAt: 'desc' },
  });

  for (const log of logs || []) {
    const parsed = parseHomeworkMetaLog(log.message);
    if (!parsed || !uniqueIds.includes(parsed.homeworkId)) {
      continue;
    }
    if (!map.has(parsed.homeworkId)) {
      map.set(parsed.homeworkId, {
        schoolId: parsed.schoolId,
        attachments: parsed.attachments,
      });
    }
  }

  return map;
}

export async function loadHomeworkAttachmentsMap(
  prisma: any,
  homeworkIds: string[],
  r2Storage?: R2StorageService,
): Promise<Map<string, HomeworkAttachmentView[]>> {
  const rawMap = await loadRawHomeworkAttachmentsMap(prisma, homeworkIds);
  const viewMap = new Map<string, HomeworkAttachmentView[]>();

  await Promise.all(
    Array.from(rawMap.entries()).map(async ([hwId, entry]) => {
      const views = await Promise.all(
        entry.attachments.map((att) =>
          resolveHomeworkAttachmentView(att, r2Storage),
        ),
      );
      viewMap.set(hwId, views);
    }),
  );

  return viewMap;
}

export async function saveHomeworkAttachmentsRecord(
  prisma: any,
  schoolId: string,
  homeworkId: string,
  attachments: HomeworkAttachmentRecord[],
): Promise<void> {
  if (typeof prisma?.systemLog?.findMany !== 'function') {
    return;
  }
  const prefix = buildHomeworkMetaPrefix(schoolId, homeworkId);
  const existing = await prisma.systemLog.findMany({
    where: {
      level: HOMEWORK_META_LOG_LEVEL,
      message: { startsWith: prefix },
    },
    orderBy: { createdAt: 'desc' },
  });

  if (attachments.length === 0) {
    if (existing.length > 0 && typeof prisma.systemLog.deleteMany === 'function') {
      await prisma.systemLog.deleteMany({
        where: { id: { in: existing.map((e: any) => e.id) } },
      });
    }
    return;
  }

  const message = `${prefix}${JSON.stringify({
    schoolId,
    homeworkId,
    attachments,
  })}`;

  if (existing.length > 0 && typeof prisma.systemLog.update === 'function') {
    const [latest, ...stale] = existing;
    await prisma.systemLog.update({
      where: { id: latest.id },
      data: { message },
    });
    if (stale.length > 0 && typeof prisma.systemLog.deleteMany === 'function') {
      await prisma.systemLog.deleteMany({
        where: { id: { in: stale.map((s: any) => s.id) } },
      });
    }
  } else {
    await prisma.systemLog.create({
      data: {
        level: HOMEWORK_META_LOG_LEVEL,
        message,
      },
    });
  }
}

export async function enrichHomeworksWithAttachments<T extends { id: string }>(
  prisma: any,
  homeworks: T[],
  r2Storage?: R2StorageService,
): Promise<
  Array<
    T & {
      attachments: HomeworkAttachmentView[];
      attachmentUrl: string | null;
    }
  >
> {
  if (!Array.isArray(homeworks) || homeworks.length === 0) {
    return [];
  }
  const map = await loadHomeworkAttachmentsMap(
    prisma,
    homeworks.map((h) => h.id),
    r2Storage,
  );
  return homeworks.map((hw) => {
    const attachments = map.get(hw.id) || [];
    return {
      ...hw,
      attachments,
      attachmentUrl: attachments[0]?.url || null,
    };
  });
}

export function resolveLocalUploadAbsolutePath(rawKey: string): string | null {
  const cleaned = String(rawKey || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const uploadsRoot = path.resolve(process.cwd(), 'uploads');
  const relativeFromUploads = cleaned.startsWith('uploads/')
    ? cleaned.slice('uploads/'.length)
    : cleaned;
  const abs = path.resolve(uploadsRoot, relativeFromUploads);
  if (!abs.startsWith(uploadsRoot + path.sep)) {
    return null;
  }
  return abs;
}

export async function deleteHomeworkAttachmentStorage(
  att: HomeworkAttachmentRecord,
  r2Storage?: R2StorageService,
): Promise<void> {
  const keys = [att.key, att.thumbnailKey].filter((k): k is string => Boolean(k));
  for (const key of keys) {
    if (r2Storage?.isEnabled() && r2Storage.isStructuredObjectKey(key)) {
      await r2Storage.deleteObject(key);
    } else {
      const localPath = resolveLocalUploadAbsolutePath(key);
      if (localPath && fs.existsSync(localPath)) {
        try {
          fs.unlinkSync(localPath);
        } catch {
          // Ignore file removal race
        }
      }
    }
  }
}
