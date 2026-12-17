import { logger } from "../utils/logger.js";

const CLIENT_ERRORS = {
  400: ["BAD_REQUEST", "The request could not be understood."],
  401: ["UNAUTHORIZED", "Authentication is required."],
  403: ["FORBIDDEN", "You do not have permission to do that."],
  404: ["NOT_FOUND", "The requested resource was not found."],
  405: ["METHOD_NOT_ALLOWED", "That method is not allowed here."],
  408: ["REQUEST_TIMEOUT", "The request timed out."],
  409: ["CONFLICT", "The request conflicts with the current state."],
  413: ["PAYLOAD_TOO_LARGE", "The request body is too large."],
  415: ["UNSUPPORTED_MEDIA_TYPE", "The request format is not supported."],
  429: ["RATE_LIMITED", "Too many requests. Please try again later."]
};

const PRIVATE_DIAGNOSTIC_CODE = /(?:^|_)(?:PROVIDER|MODEL)(?:_|$)|^(?:TAVILY|JINA|WEB_SEARCH|WEBSITE_EXTRACTION|OPENWEATHER|GEOAPIFY|LOCATIONIQ|TOMTOM|NEARBY_SEARCH|LOCATION_LOOKUP|LOCATION_QUOTA|REVERSE_GEOCODE_UNCONFIGURED|WEATHER_(?:AUTH|PROVIDER|RATE|INVALID|TIMEOUT)|RESEARCH_(?:AUTH|QUOTA|RATE|FAILED|TIMEOUT|INVALID)|DEEP_RESEARCH_UNAVAILABLE|AI_REQUEST_FAILED|AI_PROVIDERS_UNAVAILABLE|AI_INVALID_IMAGE_REQUEST|AI_CLARIFICATION_NEEDED)/i;
const PRIVATE_DIAGNOSTIC_MESSAGE = /\b[A-Z0-9_]*(?:API_KEY|SERVICE_URL)\b|\b(?:Tavily|Jina Reader|Geoapify|LocationIQ|TomTom|OpenWeather|Open-Meteo|Google Places)\b|\b(?:provider|providers|model)\b/i;

function privateDiagnosticError(error) {
  return PRIVATE_DIAGNOSTIC_CODE.test(error?.code ?? "")
    || PRIVATE_DIAGNOSTIC_MESSAGE.test(error?.message ?? "");
}

function normalizePrivateError(error) {
  const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
  if (statusCode === 429) {
    return { statusCode, code: "RATE_LIMITED", message: "Too many requests. Please try again later." };
  }
  if (statusCode >= 500) {
    return { statusCode, code: "SERVICE_UNAVAILABLE", message: "The service is currently unavailable. Please try again later." };
  }
  const [code, message] = CLIENT_ERRORS[statusCode] ?? ["CLIENT_ERROR", "The request could not be processed."];
  return { statusCode, code, message };
}

// Only safe, user-meaningful error data is returned to the client.
export function normalizePublicError(error) {
  if (error?.isOperational) {
    if (privateDiagnosticError(error)) return normalizePrivateError(error);
    return { statusCode: error.statusCode, code: error.code, message: error.message, details: error.details };
  }

  switch (error?.type) {
    case "entity.parse.failed":
      return { statusCode: 400, code: "INVALID_JSON", message: "The request body is not valid JSON." };
    case "entity.too.large":
      return { statusCode: 413, code: "PAYLOAD_TOO_LARGE", message: "The request body is too large." };
    case "encoding.unsupported":
    case "charset.unsupported":
      return { statusCode: 415, code: "UNSUPPORTED_MEDIA_TYPE", message: "The request encoding is not supported." };
    case "request.aborted":
      return { statusCode: 400, code: "REQUEST_ABORTED", message: "The request was aborted before it finished." };
    default:
      break;
  }

  if (
    ["MongoNetworkError", "MongoNetworkTimeoutError", "MongoServerSelectionError", "MongooseServerSelectionError"].includes(error?.name) ||
    /before initial connection is complete|buffering timed out/i.test(error?.message ?? "")
  ) {
    return { statusCode: 503, code: "DATABASE_UNAVAILABLE", message: "The database connection is temporarily unavailable. Please try again shortly." };
  }

  if (error?.name === "ValidationError") {
    return { statusCode: 400, code: "VALIDATION_ERROR", message: "The supplied data is invalid." };
  }
  if (error?.code === 11000) {
    return { statusCode: 409, code: "DUPLICATE_RESOURCE", message: "A record with those details already exists." };
  }
  if (error?.name === "CastError") {
    return { statusCode: 400, code: "INVALID_IDENTIFIER", message: "The supplied identifier is invalid." };
  }

  const status = error?.status ?? error?.statusCode;
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    const [code, message] = CLIENT_ERRORS[status] ?? ["CLIENT_ERROR", "The request could not be processed."];
    return { statusCode: status, code, message };
  }

  return { statusCode: 500, code: "INTERNAL_ERROR", message: "An unexpected error occurred." };
}

export function createErrorHandler() {
  return function errorHandler(error, req, res, next) {
    if (res.headersSent) return next(error);

    const { statusCode, code, message, details } = normalizePublicError(error);
    const responseMessage = req.lifeMemorySaved === true && statusCode >= 500
      ? `${message} Your note was saved to My Life, but the AI could not answer this time.`
      : message;

    if (statusCode >= 500) {
      // Compact server metadata goes to logs; messages and stacks never go into structured logs.
      logger.error("Request failed", {
        requestId: req.id,
        method: req.method,
        path: req.originalUrl?.split("?")[0],
        errorName: error?.name,
        errorCode: error?.code
      });
    }

    res.status(statusCode).json({
      success: false,
      error: {
        code,
        message: responseMessage,
        ...(details ? { details } : {})
      },
      requestId: req.id
    });
  };
}

export const errorHandler = createErrorHandler();
