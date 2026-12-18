import { v2 as cloudinary } from "cloudinary";
import { env } from "../config/env.js";
import { logger } from "../core/utils/logger.js";

let configured = false;

export function cloudinaryConfigured() {
  return Boolean(env.cloudinaryCloudName && env.cloudinaryApiKey && env.cloudinaryApiSecret);
}

function configure() {
  if (configured) return;
  if (!cloudinaryConfigured()) return;
  cloudinary.config({
    cloud_name: env.cloudinaryCloudName,
    api_key: env.cloudinaryApiKey,
    api_secret: env.cloudinaryApiSecret,
    secure: true
  });
  configured = true;
}

export async function uploadAttachment(file, { kind, name }) {
  configure();
  if (!cloudinaryConfigured()) return null;

  const resourceType = kind === "image" ? "image" : "raw";
  try {
    return await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          resource_type: resourceType,
          folder: env.cloudinaryFolder,
          public_id: `${Date.now()}-${name.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 80)}`,
          overwrite: false
        },
        (error, result) => error ? reject(error) : resolve({
          url: result.secure_url,
          publicId: result.public_id,
          resourceType: result.resource_type,
          format: result.format,
          bytes: result.bytes
        })
      );
      stream.end(file);
    });
  } catch (error) {
    logger.warn("cloudinary_attachment_upload_failed", {
      name: String(name).slice(0, 100),
      error: error?.message ? String(error.message).slice(0, 300) : "unknown"
    });
    return null;
  }
}
