import { v2 as cloudinary } from "cloudinary";
import { env } from "../config/env.js";
import { logger } from "../core/utils/logger.js";

let configured = false;

export function cloudinaryConfigured() {
  return Boolean(env.cloudinaryCloudName && env.cloudinaryApiKey && env.cloudinaryApiSecret);
}

function configure() {
  if (configured) return;
  if (!env.cloudinaryCloudName) return;
  cloudinary.config({
    cloud_name: env.cloudinaryCloudName,
    ...(env.cloudinaryApiKey ? { api_key: env.cloudinaryApiKey } : {}),
    ...(env.cloudinaryApiSecret ? { api_secret: env.cloudinaryApiSecret } : {}),
    secure: true,
    timeout: 30_000
  });
  configured = true;
}

export async function uploadAttachment(file, { kind, name }) {
  configure();
  if (!env.cloudinaryCloudName || (!cloudinaryConfigured() && !env.cloudinaryUploadPreset)) return null;

  const resourceType = kind === "image" ? "image" : "raw";
  try {
    return await new Promise((resolve, reject) => {
      const options = {
        resource_type: resourceType,
        folder: env.cloudinaryFolder,
        public_id: `${Date.now()}-${name.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 80)}`,
        overwrite: false
      };
      const callback = (error, result) => error ? reject(error) : resolve({
        url: result.secure_url,
        publicId: result.public_id,
        resourceType: result.resource_type,
        format: result.format,
        bytes: result.bytes
      });
      const stream = env.cloudinaryUploadPreset
        ? cloudinary.uploader.unsigned_upload_stream(env.cloudinaryUploadPreset, options, callback)
        : cloudinary.uploader.upload_stream(options, callback);
      stream.end(file);
    });
  } catch (error) {
    logger.warn("cloudinary_attachment_upload_failed", {
      name: String(name).slice(0, 100),
      httpCode: error?.http_code,
      errorCode: error?.error?.code,
      error: String(error?.error?.message ?? error?.message ?? "unknown").slice(0, 300)
    });
    return null;
  }
}
