export function isProviderFallbackEligible(error) {
  return error?.isOperational === true
    && (error.statusCode === 429 || error.statusCode >= 500);
}
