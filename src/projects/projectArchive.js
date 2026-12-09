import path from "node:path";
import yauzl from "yauzl";
import yazl from "yazl";
import { AppError } from "../core/errors/AppError.js";

export const PROJECT_ARCHIVE_LIMITS = Object.freeze({
  uploadBytes: 20 * 1024 * 1024,
  entryCount: 400,
  entryBytes: 12 * 1024 * 1024,
  expandedBytes: 40 * 1024 * 1024,
  outputBytes: 45 * 1024 * 1024
});

function invalidArchive(message = "The project archive is invalid or contains unsafe paths.") {
  return new AppError(message, 400, "INVALID_PROJECT_ARCHIVE");
}

function safeArchivePath(fileName) {
  const normalized = fileName.replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.includes("\0") ||
    /[\u0001-\u001f\u007f]/.test(normalized) ||
    normalized.includes(":") ||
    yauzl.validateFileName(normalized)
  ) throw invalidArchive();

  const result = path.posix.normalize(normalized);
  const segments = result.split("/").filter(Boolean);
  if (
    result === "." ||
    result === ".." ||
    result.startsWith("../") ||
    result.startsWith("/") ||
    result.length > 240 ||
    segments.some((segment) =>
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)
    )
  ) throw invalidArchive();
  return result;
}

function registerPath(paths, filePath, isDirectory) {
  const key = filePath.replace(/\/$/, "").toLocaleLowerCase("en-US");
  if (paths.has(key)) return false;
  const segments = key.split("/");
  for (let index = 1; index < segments.length; index += 1) {
    if (paths.get(segments.slice(0, index).join("/")) === "file") return false;
  }
  if (!isDirectory) {
    for (const [existingPath] of paths) {
      if (existingPath.startsWith(`${key}/`)) return false;
    }
  }
  paths.set(key, isDirectory ? "directory" : "file");
  return true;
}

function isRegularFile(entry, isDirectory) {
  const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
  const kind = mode & 0xf000;
  if (kind === 0) return true;
  if (kind === 0x8000) return !isDirectory;
  if (kind === 0x4000) return isDirectory;
  throw invalidArchive("The archive contains an unsupported link or special file.");
}

function openArchive(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, {
      lazyEntries: true,
      decodeStrings: true,
      validateEntrySizes: true
    }, (error, zipFile) => {
      if (error) {
        reject(invalidArchive());
        return;
      }
      resolve(zipFile);
    });
  });
}

export async function readProjectArchive(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > PROJECT_ARCHIVE_LIMITS.uploadBytes) {
    throw new AppError("The uploaded project archive exceeds the 20 MiB limit.", 413, "PROJECT_UPLOAD_TOO_LARGE");
  }

  const zipFile = await openArchive(buffer);
  return new Promise((resolve, reject) => {
    const files = [];
    const paths = new Map();
    let entries = 0;
    let declaredBytes = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (zipFile.isOpen) zipFile.close();
      reject(error?.isOperational ? error : invalidArchive());
    };

    zipFile.on("error", () => fail(invalidArchive()));
    zipFile.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(files);
    });
    zipFile.on("entry", (entry) => {
      if (settled) return;
      entries += 1;
      if (entries > PROJECT_ARCHIVE_LIMITS.entryCount) {
        fail(invalidArchive("The project archive contains too many entries."));
        return;
      }
      const isDirectory = entry.fileName.endsWith("/");
      let filePath;
      try {
        filePath = safeArchivePath(entry.fileName);
        if (!isRegularFile(entry, isDirectory)) {
          throw invalidArchive("The archive entry type does not match its path.");
        }
      } catch (error) {
        fail(error);
        return;
      }

      if (isDirectory) {
        if (!registerPath(paths, filePath, true)) {
          fail(invalidArchive("The project archive contains duplicate paths."));
          return;
        }
        files.push({ path: filePath, buffer: Buffer.alloc(0), isDirectory: true });
        zipFile.readEntry();
        return;
      }
      if ((entry.generalPurposeBitFlag & 1) !== 0) {
        fail(invalidArchive("Password-protected project archives are not supported."));
        return;
      }
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize > PROJECT_ARCHIVE_LIMITS.entryBytes) {
        fail(invalidArchive("A project file exceeds the 12 MiB per-file limit."));
        return;
      }
      declaredBytes += entry.uncompressedSize;
      if (declaredBytes > PROJECT_ARCHIVE_LIMITS.expandedBytes) {
        fail(invalidArchive("The project archive expands beyond the 40 MiB limit."));
        return;
      }

      if (!registerPath(paths, filePath, false)) {
        fail(invalidArchive("The project archive contains duplicate file paths."));
        return;
      }

      zipFile.openReadStream(entry, (error, stream) => {
        if (error) {
          fail(invalidArchive());
          return;
        }
        const chunks = [];
        let actualSize = 0;
        stream.on("data", (chunk) => {
          actualSize += chunk.length;
          if (actualSize > entry.uncompressedSize || actualSize > PROJECT_ARCHIVE_LIMITS.entryBytes) {
            stream.destroy();
            fail(invalidArchive("A project file exceeds its declared size."));
            return;
          }
          chunks.push(chunk);
        });
        stream.on("error", () => fail(invalidArchive()));
        stream.on("end", () => {
          if (settled) return;
          if (actualSize !== entry.uncompressedSize) {
            fail(invalidArchive());
            return;
          }
          files.push({ path: filePath, buffer: Buffer.concat(chunks, actualSize) });
          zipFile.readEntry();
        });
      });
    });
    zipFile.readEntry();
  });
}

export function readProjectFile(file) {
  const name = path.posix.basename(String(file?.originalname ?? "").replace(/\\/g, "/"));
  const filePath = safeArchivePath(name);
  return [{ path: filePath, buffer: file.buffer }];
}

export async function writeProjectArchive(files, report) {
  const zipFile = new yazl.ZipFile();
  const names = new Map();
  const reportBase = "DREAMLINE_AI_AUDIT_REPORT.md";
  let reportPath = reportBase;
  let suffix = 1;

  for (const file of files) {
    const filePath = safeArchivePath(file.path);
    if (!registerPath(names, filePath, Boolean(file.isDirectory))) {
      throw invalidArchive("The project contains duplicate or conflicting file paths.");
    }
    if (file.isDirectory) zipFile.addEmptyDirectory(filePath.replace(/\/$/, ""));
    else zipFile.addBuffer(file.buffer, filePath, { compress: true });
  }
  while (!registerPath(names, reportPath, false)) {
    reportPath = `DREAMLINE_AI_AUDIT_REPORT-${suffix}.md`;
    suffix += 1;
  }
  zipFile.addBuffer(Buffer.from(report, "utf8"), reportPath, { compress: true });
  zipFile.end();

  const chunks = [];
  let total = 0;
  for await (const chunk of zipFile.outputStream) {
    total += chunk.length;
    if (total > PROJECT_ARCHIVE_LIMITS.outputBytes) {
      zipFile.outputStream.destroy();
      throw new AppError("The audit archive exceeds the 45 MiB output limit.", 413, "PROJECT_OUTPUT_TOO_LARGE");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}
