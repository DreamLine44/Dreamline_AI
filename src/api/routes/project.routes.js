import { Router } from "express";
import multer from "multer";
import { AppError } from "../../core/errors/AppError.js";
import { requireAuth } from "../../auth/auth.middleware.js";
import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { createRateLimiter } from "../../core/middleware/rateLimit.js";
import { logger } from "../../core/utils/logger.js";
import { clientAbortScope } from "../../core/http/sse.js";
import { auditProjectFiles } from "../../projects/projectAuditService.js";
import { PROJECT_ARCHIVE_LIMITS, readProjectArchive, readProjectFile, writeProjectArchive } from "../../projects/projectArchive.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PROJECT_ARCHIVE_LIMITS.uploadBytes, files: 1, fields: 1, fieldSize: 16 }
});

function receiveProject(req, res, next) {
  upload.single("project")(req, res, (error) => {
    if (!error) {
      next();
      return;
    }
    if (error.code === "LIMIT_FILE_SIZE") {
      next(new AppError("The uploaded project must be 20 MiB or smaller.", 413, "PROJECT_UPLOAD_TOO_LARGE"));
      return;
    }
    if (error instanceof multer.MulterError) {
      next(new AppError("Upload exactly one project file in the project field.", 400, "INVALID_PROJECT_UPLOAD"));
      return;
    }
    next(error);
  });
}

function getService(req) {
  const service = req.app.locals.ai?.service;
  if (!service) throw new AppError("The AI service is not available.", 503, "AI_SERVICE_UNAVAILABLE");
  return service;
}

export function createProjectRouter({ authenticate = requireAuth, resolveService = getService } = {}) {
  const router = Router();
  const auditLimit = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    message: "Project audits are limited to five per hour to control provider cost.",
    keyGenerator: (req) => String(req.auth?.userId ?? req.ip)
  });

  router.post("/audit", authenticate, auditLimit, receiveProject, asyncHandler(async (req, res) => {
    const scope = clientAbortScope(req, res);
    try {
      if (req.body?.confirmProviderProcessing !== "true") {
        throw new AppError("Confirm that eligible source files may be sent to the configured AI provider.", 400, "PROJECT_PROVIDER_CONSENT_REQUIRED");
      }
      if (!req.file || !Buffer.isBuffer(req.file.buffer)) {
        throw new AppError("Choose one ZIP archive or source file to audit.", 400, "PROJECT_FILE_REQUIRED");
      }

      const isZip = req.file.originalname.toLowerCase().endsWith(".zip");
      const files = isZip
        ? await readProjectArchive(req.file.buffer)
        : readProjectFile(req.file);
      const result = await auditProjectFiles({
        files,
        service: resolveService(req),
        userId: req.auth.userId,
        requestId: req.id,
        signal: scope.signal
      });
      if (scope.signal.aborted || res.destroyed) return;
      const archive = await writeProjectArchive(result.files, result.report);
      if (scope.signal.aborted || res.destroyed) return;
      logger.info("project_audit_completed", {
        requestId: req.id,
        userId: req.auth.userId,
        ...result.summary
      });
      res.status(200).set({
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="dreamline-project-audit.zip"',
        "Cache-Control": "no-store",
        "X-Project-Files-Reviewed": String(result.summary.reviewed),
        "X-Project-Files-Changed": String(result.summary.changed),
        "X-Project-Findings": String(result.summary.findings),
        "X-Project-Files-Skipped": String(result.summary.skipped)
      }).send(archive);
    } catch (error) {
      if (!scope.signal.aborted && !res.destroyed) throw error;
    } finally {
      scope.dispose();
    }
  }));
  return router;
}

export default createProjectRouter();
